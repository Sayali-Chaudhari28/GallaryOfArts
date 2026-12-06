import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

const API_BASE = "https://apiv2.shiprocket.in/v1/external";
const TOKEN_LIFETIME_MS = 9 * 24 * 60 * 60 * 1000;
const QUOTE_LIFETIME_MS = 15 * 60 * 1000;
const AUTH_FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
const TRANSIENT_AUTH_COOLDOWN_MS = 60 * 1000;

type ShiprocketToken = { value: string; expiresAt: number };
let cachedToken: ShiprocketToken | null = null;
let pendingTokenRequest: Promise<string> | null = null;
let authRetryAt = 0;

export class ShippingInputError extends Error {}

export class ProductPackageDetailsError extends ShippingInputError {}

export class ShiprocketRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly responseFields: string[] = [],
    readonly errorFields: string[] = [],
  ) {
    super(message);
  }
}

export class ShiprocketAuthenticationError extends Error {
  constructor(readonly retryAt: number, cause?: unknown) {
    super("Shiprocket authentication is temporarily unavailable.", { cause });
    this.name = "ShiprocketAuthenticationError";
  }
}

export type Parcel = {
  weight: number;
  length: number;
  breadth: number;
  height: number;
};

export type CourierRate = {
  courierId: number;
  courierName: string;
  amount: number;
  estimatedDelivery: string;
};

export type ShippingQuote = {
  userId: string;
  pincode: string;
  items: Array<{ productId: string; quantity: number }>;
  parcel: Parcel;
  courierId: number;
  courierName: string;
  amount: number;
  expiresAt: number;
};

export type ProductParcelFields = {
  name?: string;
  weightKg?: number;
  lengthCm?: number;
  breadthCm?: number;
  heightCm?: number;
};

export function isShiprocketEnabled() {
  return process.env.SHIPROCKET_ENABLED === "true";
}

export function requireShiprocketConfiguration() {
  const email = process.env.SHIPROCKET_API_EMAIL?.trim();
  const password = process.env.SHIPROCKET_API_PASSWORD;
  const pickupLocation = process.env.SHIPROCKET_PICKUP_LOCATION?.trim();
  const pickupPostcode = process.env.SHIPROCKET_PICKUP_PIN?.trim();
  if (!email || !password || !pickupLocation || !/^\d{6}$/.test(pickupPostcode || "")) {
    throw new Error("Shiprocket is enabled but its API credentials or pickup location settings are missing.");
  }
  return { email, password, pickupLocation, pickupPostcode };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function responseData(value: Record<string, unknown>) {
  let current = isRecord(value.response) ? value.response : value;
  const resolved = { ...current };
  for (let depth = 0; depth < 4 && isRecord(current.data); depth += 1) {
    current = current.data;
    Object.assign(resolved, current);
  }
  return resolved;
}

function responseMetadata(value: Record<string, unknown>) {
  const outer = isRecord(value.response) ? value.response : value;
  const rawData = outer.data;
  const nestedData = isRecord(rawData) ? rawData.data : undefined;
  const data = responseData(value);
  const providerOrderId = data.order_id ?? value.order_id;
  const shipmentId = data.shipment_id ?? value.shipment_id;
  const providerStatus = data.status_code ?? value.status_code;
  const errorFields = isRecord(value.errors)
    ? Object.keys(value.errors)
    : isRecord(data.errors) ? Object.keys(data.errors) : [];
  return {
    responseFields: Object.keys(value).slice(0, 12),
    errorFields: errorFields.slice(0, 12),
    dataType: rawData === null ? "null" : Array.isArray(rawData) ? "array" : rawData === undefined ? "missing" : typeof rawData,
    ...(Array.isArray(rawData) ? { dataLength: rawData.length } : {}),
    dataFields: isRecord(rawData) ? Object.keys(rawData).slice(0, 12) : [],
    nestedDataType: nestedData === null ? "null" : Array.isArray(nestedData) ? "array" : nestedData === undefined ? "missing" : typeof nestedData,
    ...(isRecord(nestedData)
      ? { nestedDataFields: Object.keys(nestedData).slice(0, 12) }
      : {}),
    resolvedDataFields: Object.keys(data).slice(0, 12),
    messagePresent: [value.message, data.message].some(
      (message) => typeof message === "string" && Boolean(message.trim()),
    ),
    ...(typeof providerStatus === "number" || typeof providerStatus === "string"
      ? { providerStatus }
      : {}),
    ...(typeof providerOrderId === "string" || typeof providerOrderId === "number"
      ? { providerOrderId: String(providerOrderId) }
      : {}),
    ...(typeof shipmentId === "string" || typeof shipmentId === "number"
      ? { shipmentId: String(shipmentId) }
      : {}),
    ...(typeof data.courier_company_id === "number" || typeof data.courier_company_id === "string"
      ? { courierId: data.courier_company_id }
      : {}),
    ...(typeof data.courier_name === "string" ? { courierName: data.courier_name } : {}),
    ...(typeof data.pickup_status === "number" || typeof data.pickup_status === "string"
      ? { pickupStatus: data.pickup_status }
      : {}),
    awbPresent: typeof data.awb_code === "string" && Boolean(data.awb_code.trim()),
  };
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body)) throw new Error("Shiprocket returned an invalid response.");
  const data = responseData(body);
  const providerStatus = Number(body.status_code ?? data.status_code);
  const responseErrors = isRecord(body.errors) ? body.errors : isRecord(data.errors) ? data.errors : {};
  const errorFields = Object.keys(responseErrors);
  const providerRejected = Number.isInteger(providerStatus) && providerStatus >= 400;
  if (!response.ok || providerRejected || errorFields.length > 0) {
    const rawMessage = typeof body.message === "string"
      ? body.message
      : typeof data.message === "string"
        ? data.message
        : "Request failed.";
    const message = rawMessage.slice(0, 240);
    throw new ShiprocketRequestError(
      `Shiprocket request failed: ${message}`,
      response.ok ? (providerRejected ? providerStatus : 422) : response.status,
      Object.keys(body).slice(0, 12),
      errorFields.slice(0, 12),
    );
  }
  return body;
}

async function requestAccessToken() {
  const { email, password } = requireShiprocketConfiguration();
  const startedAt = Date.now();
  try {
    const response = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const result = await responseJson(response);
    console.info("Shiprocket API call completed", {
      method: "POST",
      endpoint: "/auth/login",
      httpStatus: response.status,
      durationMs: Date.now() - startedAt,
      ...responseMetadata(result),
    });
    if (typeof result.token !== "string" || !result.token) {
      throw new Error("Shiprocket did not return an authentication token.");
    }
    cachedToken = { value: result.token, expiresAt: Date.now() + TOKEN_LIFETIME_MS };
    authRetryAt = 0;
    return result.token;
  } catch (cause) {
    console.error("Shiprocket API call failed", {
      method: "POST",
      endpoint: "/auth/login",
      durationMs: Date.now() - startedAt,
      errorType: cause instanceof Error ? cause.name : "UnknownError",
      ...(cause instanceof ShiprocketRequestError
        ? {
            httpStatus: cause.status,
            responseFields: cause.responseFields,
            errorFields: cause.errorFields,
          }
        : {}),
    });
    const credentialRejected = cause instanceof ShiprocketRequestError
      && cause.status >= 400
      && cause.status < 500;
    authRetryAt = Date.now() + (credentialRejected ? AUTH_FAILURE_COOLDOWN_MS : TRANSIENT_AUTH_COOLDOWN_MS);
    throw new ShiprocketAuthenticationError(authRetryAt, cause);
  }
}

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  if (Date.now() < authRetryAt) throw new ShiprocketAuthenticationError(authRetryAt);
  if (pendingTokenRequest) return pendingTokenRequest;

  const request = requestAccessToken();
  pendingTokenRequest = request;
  try {
    return await request;
  } finally {
    if (pendingTokenRequest === request) pendingTokenRequest = null;
  }
}

export async function shiprocketRequest(
  path: string,
  init: RequestInit = {},
  context?: { orderId: string },
) {
  const token = await getAccessToken();
  const method = (init.method || "GET").toUpperCase();
  const endpoint = path.split("?")[0];
  const startedAt = Date.now();
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
    const result = await responseJson(response);
    console.info("Shiprocket API call completed", {
      method,
      endpoint,
      httpStatus: response.status,
      durationMs: Date.now() - startedAt,
      ...context,
      ...responseMetadata(result),
    });
    return result;
  } catch (error) {
    console.error("Shiprocket API call failed", {
      method,
      endpoint,
      durationMs: Date.now() - startedAt,
      ...context,
      errorType: error instanceof Error ? error.name : "UnknownError",
      ...(error instanceof ShiprocketRequestError
        ? {
            httpStatus: error.status,
            responseFields: error.responseFields,
            errorFields: error.errorFields,
          }
        : {}),
    });
    throw error;
  }
}

export function packProducts(
  items: Array<{ productId: string; quantity: number }>,
  products: Array<{ _id: { toString(): string } } & ProductParcelFields>,
): Parcel {
  const byId = new Map(products.map((product) => [product._id.toString(), product]));
  let weight = 0;
  let height = 0;
  let length = 0;
  let breadth = 0;

  for (const item of items) {
    const product = byId.get(item.productId);
    if (!product) throw new ShippingInputError("A product is no longer available for shipping.");
    const { weightKg: unitWeight, lengthCm: unitLength, breadthCm: unitBreadth, heightCm: unitHeight } = product;
    if (
      typeof unitWeight !== "number" || !Number.isFinite(unitWeight) || unitWeight <= 0 ||
      typeof unitLength !== "number" || !Number.isFinite(unitLength) || unitLength <= 0 ||
      typeof unitBreadth !== "number" || !Number.isFinite(unitBreadth) || unitBreadth <= 0 ||
      typeof unitHeight !== "number" || !Number.isFinite(unitHeight) || unitHeight <= 0
    ) {
      throw new ProductPackageDetailsError(`Add package weight and dimensions to "${product.name || "a product"}" before requesting a delivery rate.`);
    }
    weight += unitWeight * item.quantity;
    length = Math.max(length, unitLength);
    breadth = Math.max(breadth, unitBreadth);
    height += unitHeight * item.quantity;
  }

  if (![weight, length, breadth, height].every((value) => Number.isFinite(value) && value > 0)) {
    throw new ShippingInputError("The packed parcel dimensions are invalid.");
  }

  return {
    weight: Number(weight.toFixed(3)),
    length: Number(length.toFixed(2)),
    breadth: Number(breadth.toFixed(2)),
    height: Number(height.toFixed(2)),
  };
}

export async function getCourierRates(
  pincode: string,
  parcel: Parcel,
  context?: { orderId: string },
): Promise<CourierRate[]> {
  const { pickupPostcode } = requireShiprocketConfiguration();
  const query = new URLSearchParams({
    pickup_postcode: pickupPostcode,
    delivery_postcode: pincode,
    weight: String(parcel.weight),
    cod: "0",
    length: String(parcel.length),
    breadth: String(parcel.breadth),
    height: String(parcel.height),
  });
  const response = await shiprocketRequest(`/courier/serviceability/?${query}`, {}, context);
  const data = isRecord(response.data) ? response.data : {};
  const rawCouriers = data.available_courier_companies;
  if (!Array.isArray(rawCouriers)) {
    const providerMessage = [response.message, data.message, response.error, data.error]
      .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
    const responseFields = Object.keys(response).slice(0, 12).join(", ") || "none";
    const dataFields = Object.keys(data).slice(0, 12).join(", ") || "none";
    throw new Error(
      providerMessage
        ? `Shiprocket serviceability response: ${providerMessage.slice(0, 240)}`
        : `Shiprocket serviceability response did not include courier rates (response fields: ${responseFields}; data fields: ${dataFields}).`,
    );
  }

  const rates = rawCouriers.flatMap((raw): CourierRate[] => {
    if (!isRecord(raw)) return [];
    const courierId = Number(raw.courier_company_id);
    const amount = Number(raw.rate ?? raw.freight_charge);
    const courierName = typeof raw.courier_name === "string" ? raw.courier_name.trim() : "";
    if (!Number.isSafeInteger(courierId) || courierId < 1 || !courierName || !Number.isFinite(amount) || amount < 0) return [];
    return [{
      courierId,
      courierName,
      amount: Number(amount.toFixed(2)),
      estimatedDelivery: typeof raw.etd === "string" ? raw.etd : "",
    }];
  });
  if (rates.length === 0) throw new ShippingInputError("No Shiprocket couriers can deliver this parcel to the entered PIN code.");
  const sortedRates = rates.sort((first, second) => first.amount - second.amount);
  console.info("Shiprocket courier rates sorted by price", {
    ...(context ? { orderId: context.orderId } : {}),
    availableCourierCount: sortedRates.length,
    lowestRate: {
      courierId: sortedRates[0].courierId,
      courierName: sortedRates[0].courierName,
      amount: sortedRates[0].amount,
    },
    nextLowestRates: sortedRates.slice(1, 5).map(({ courierId, courierName, amount }) => ({
      courierId,
      courierName,
      amount,
    })),
  });
  return sortedRates;
}

function getQuoteSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("AUTH_SECRET must be set to sign delivery quotes.");
  return secret;
}

function signQuotePayload(payload: string) {
  return createHmac("sha256", getQuoteSecret()).update(payload).digest("base64url");
}

export function createShippingQuote(input: Omit<ShippingQuote, "expiresAt">) {
  const payload = Buffer.from(JSON.stringify({
    ...input,
    expiresAt: Date.now() + QUOTE_LIFETIME_MS,
  } satisfies ShippingQuote)).toString("base64url");
  return `${payload}.${signQuotePayload(payload)}`;
}

export function readShippingQuote(token: unknown): ShippingQuote | null {
  if (typeof token !== "string" || token.length > 4000) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  const expected = Buffer.from(signQuotePayload(payload));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!isRecord(parsed)) return null;
    if (
      typeof parsed.userId !== "string" ||
      typeof parsed.pincode !== "string" ||
      !Array.isArray(parsed.items) ||
      !isRecord(parsed.parcel) ||
      !Number.isSafeInteger(parsed.courierId) ||
      typeof parsed.courierName !== "string" ||
      typeof parsed.amount !== "number" ||
      typeof parsed.expiresAt !== "number"
    ) return null;
    return parsed as ShippingQuote;
  } catch {
    return null;
  }
}

export function sameShippingItems(
  first: ShippingQuote["items"],
  second: ShippingQuote["items"],
) {
  const canonical = (items: ShippingQuote["items"]) => items
    .map(({ productId, quantity }) => `${productId}:${quantity}`)
    .sort()
    .join("|");
  return canonical(first) === canonical(second);
}

export function sameParcel(first: Parcel, second: Parcel) {
  return first.weight === second.weight
    && first.length === second.length
    && first.breadth === second.breadth
    && first.height === second.height;
}

import "server-only";

type RazorpayOrder = {
  id: string;
  amount: number;
  currency: string;
};

type RazorpayPayment = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function credentials() {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    throw new Error("Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
  }
  return { keyId, keySecret };
}

export function getRazorpayKeyId() {
  return credentials().keyId;
}

async function razorpayRequest(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const { keyId, keySecret } = credentials();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`);
  headers.set("Content-Type", "application/json");
  const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
    ...init,
    headers,
    cache: "no-store",
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = isRecord(body) && isRecord(body.error) && typeof body.error.description === "string"
      ? body.error.description
      : "Razorpay could not process the payment request.";
    throw new Error(message);
  }
  if (!isRecord(body)) throw new Error("Razorpay returned an invalid response.");
  return body;
}

export async function createRazorpayOrder(amount: number, receipt: string): Promise<RazorpayOrder> {
  const body = await razorpayRequest("orders", {
    method: "POST",
    body: JSON.stringify({ amount, currency: "INR", receipt }),
  });
  if (typeof body.id !== "string" || typeof body.amount !== "number" || typeof body.currency !== "string") {
    throw new Error("Razorpay returned an incomplete order.");
  }
  return { id: body.id, amount: body.amount, currency: body.currency };
}

export async function getRazorpayPayment(paymentId: string): Promise<RazorpayPayment> {
  const body = await razorpayRequest(`payments/${encodeURIComponent(paymentId)}`);
  if (
    typeof body.id !== "string" ||
    typeof body.order_id !== "string" ||
    typeof body.amount !== "number" ||
    typeof body.currency !== "string" ||
    typeof body.status !== "string"
  ) {
    throw new Error("Razorpay returned incomplete payment details.");
  }
  return {
    id: body.id,
    order_id: body.order_id,
    amount: body.amount,
    currency: body.currency,
    status: body.status,
  };
}

export async function captureRazorpayPayment(paymentId: string, amount: number): Promise<RazorpayPayment> {
  const body = await razorpayRequest(`payments/${encodeURIComponent(paymentId)}/capture`, {
    method: "POST",
    body: JSON.stringify({ amount, currency: "INR" }),
  });
  if (
    typeof body.id !== "string" ||
    typeof body.order_id !== "string" ||
    typeof body.amount !== "number" ||
    typeof body.currency !== "string" ||
    typeof body.status !== "string"
  ) {
    throw new Error("Razorpay returned incomplete payment details.");
  }
  return {
    id: body.id,
    order_id: body.order_id,
    amount: body.amount,
    currency: body.currency,
    status: body.status,
  };
}

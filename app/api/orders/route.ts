import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { ObjectId, type Db } from "mongodb";
import { getDb, getMongoClient } from "@/lib/mongodb";
import { getSession } from "@/lib/auth";
import { getShippingAmount } from "@/lib/shipping";
import type { ShippingSettings } from "@/lib/shipping";
import { getShippingSettings } from "@/lib/shipping-settings";
import { createRazorpayOrder, getRazorpayKeyId } from "@/lib/razorpay";
import { getReservationExpiry, releaseExpiredOrderReservation } from "@/lib/order-reservations";
import { createGuestTrackingToken } from "@/lib/guest-order-tracking";
import { IndianPincodeLookupError, isIndianPincodeValid } from "@/lib/indian-pincode";
import {
  getCourierRates,
  isShiprocketEnabled,
  packProducts,
  ProductPackageDetailsError,
  readShippingQuote,
  sameParcel,
  sameShippingItems,
  type ShippingQuote,
} from "@/lib/shiprocket";
import type { CheckoutDetails } from "@/types";

export const runtime = "nodejs";

type ProductDocument = {
  _id: ObjectId;
  name: string;
  price: number;
  stock: number;
  active: boolean;
  image?: string;
  weightKg?: number;
  lengthCm?: number;
  breadthCm?: number;
  heightCm?: number;
};
type OrderItem = { productId: string; name: string; quantity: number; price: number; image?: string };
type OrderDocument = {
  _id: ObjectId; userId?: string; customer: CheckoutDetails; items: OrderItem[];
  subtotal: number; shipping: number; total: number; status: string; createdAt: Date; updatedAt: Date;
  paymentMethod: "upi" | "card"; paymentStatus: "pending" | "paid" | "expired" | "refund_pending" | "refunded";
  stockReservationStatus?: "reserved" | "released" | "consumed"; reservationExpiresAt?: Date;
  checkoutFingerprint?: string;
  razorpayOrderId?: string; razorpayPaymentId?: string;
  shippingProvider?: "shiprocket";
  shippingCourierId?: number;
  shippingCourierName?: string;
  shippingEstimatedDelivery?: string;
  shippingParcel?: { weight: number; length: number; breadth: number; height: number };
};
type OrderOwner = { userId?: string; email: string };

class OrderError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanField(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function idempotentOrderId(ownerKey: string, key: string) {
  return new ObjectId(createHash("sha256").update(`${ownerKey}:${key}`).digest("hex").slice(0, 24));
}

function getCheckoutFingerprint(
  ownerKey: string,
  customer: CheckoutDetails,
  items: Array<{ productId: string; quantity: number }>,
  quote: ShippingQuote | null,
) {
  const canonicalItems = [...items]
    .sort((first, second) => first.productId.localeCompare(second.productId));
  const shipping = quote ? {
    pincode: quote.pincode,
    items: [...quote.items].sort((first, second) => first.productId.localeCompare(second.productId)),
    courierId: quote.courierId,
    courierName: quote.courierName,
    amount: quote.amount,
    estimatedDelivery: quote.estimatedDelivery,
  } : null;
  return createHash("sha256")
    .update(JSON.stringify({ ownerKey, customer, items: canonicalItems, shipping }))
    .digest("hex");
}

function assertCheckoutFingerprint(order: OrderDocument, fingerprint: string) {
  if (order.checkoutFingerprint !== fingerprint) {
    throw new OrderError("Your cart or delivery details changed. Refresh checkout to get the correct payment amount.", 409);
  }
}

function ownedOrderFilter(id: ObjectId, owner: OrderOwner) {
  return owner.userId
    ? { _id: id, userId: owner.userId }
    : { _id: id, userId: { $exists: false }, "customer.email": owner.email };
}

function isDuplicateKey(error: unknown) {
  return (error as { code?: number })?.code === 11000;
}

function transactionsUnsupported(error: unknown) {
  const issue = error as { code?: number; message?: string };
  const message = issue.message?.toLowerCase() || "";
  return issue.code === 20 || message.includes("transaction numbers are only allowed on a replica set member or mongos") || message.includes("transactions are not supported");
}

function validateProducts(documents: ProductDocument[], quantities: Map<string, number>) {
  const products = new Map(documents.map((product) => [product._id.toString(), product]));
  if (products.size !== quantities.size) throw new OrderError("A product in your cart is no longer available.", 409);
  const items: OrderItem[] = [];
  for (const [productId, quantity] of quantities) {
    const product = products.get(productId)!;
    if (!Number.isFinite(product.price) || product.price < 0 || !Number.isInteger(product.stock) || product.stock < 0) {
      throw new OrderError(`${product.name || "A product"} has invalid price or stock information. Please contact the shop.`, 409);
    }
    if (product.stock < quantity) {
      throw new OrderError(product.stock === 0 ? `${product.name} is out of stock.` : `Only ${product.stock} unit(s) of ${product.name} are currently available.`, 409);
    }
    items.push({ productId, name: product.name, quantity, price: product.price, ...(typeof product.image === "string" ? { image: product.image } : {}) });
  }
  return { products, items };
}

function makeOrder(
  id: ObjectId,
  userId: string | undefined,
  customer: CheckoutDetails,
  items: OrderItem[],
  shippingSettings: ShippingSettings,
  checkoutFingerprint: string,
  liveShipping?: ShippingQuote,
): OrderDocument {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const shipping = liveShipping?.amount ?? getShippingAmount(subtotal, shippingSettings);
  const now = new Date();
  return {
    _id: id, ...(userId ? { userId } : {}), customer, items, subtotal, shipping, total: subtotal + shipping,
    status: "pending", paymentMethod: "upi", paymentStatus: "pending",
    checkoutFingerprint,
    stockReservationStatus: "reserved", reservationExpiresAt: getReservationExpiry(now),
    ...(liveShipping ? {
      shippingProvider: "shiprocket" as const,
      shippingCourierId: liveShipping.courierId,
      shippingCourierName: liveShipping.courierName,
      shippingEstimatedDelivery: liveShipping.estimatedDelivery,
      shippingParcel: liveShipping.parcel,
    } : {}),
    createdAt: now, updatedAt: now,
  };
}

async function paymentResponse(db: Db, id: ObjectId, owner: OrderOwner) {
  const orders = db.collection<OrderDocument>("orders");
  const order = await orders.findOne(ownedOrderFilter(id, owner));
  if (!order) throw new Error("The saved order could not be loaded.");
  if (order.paymentStatus === "paid") {
    return NextResponse.json({
      ok: true,
      id: id.toString(),
      paid: true,
      ...(!owner.userId ? { guestTrackingToken: createGuestTrackingToken(id.toString(), owner.email) } : {}),
    });
  }
  const reservationExpiresAt = order.reservationExpiresAt ?? getReservationExpiry(order.createdAt);
  if (
    order.paymentStatus === "expired" ||
    order.stockReservationStatus === "released" ||
    reservationExpiresAt <= new Date()
  ) {
    await releaseExpiredOrderReservation(id);
    return NextResponse.json(
      { ok: false, message: "Your 24-hour payment reservation expired. Return to your cart and place the order again." },
      { status: 410 },
    );
  }
  const keyId = getRazorpayKeyId();
  let razorpayOrderId = order.razorpayOrderId;
  if (!razorpayOrderId) {
    const amount = Math.round(order.total * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("The order total is invalid for UPI payment.");
    const gatewayOrder = await createRazorpayOrder(amount, id.toString());
    if (gatewayOrder.amount !== amount || gatewayOrder.currency !== "INR") {
      throw new Error("Razorpay returned an order with an unexpected amount or currency.");
    }
    await orders.updateOne(
      { ...ownedOrderFilter(id, owner), paymentStatus: "pending", razorpayOrderId: { $exists: false } },
      { $set: { razorpayOrderId: gatewayOrder.id, updatedAt: new Date() } },
    );
    const savedOrder = await orders.findOne(ownedOrderFilter(id, owner));
    if (!savedOrder?.razorpayOrderId) throw new Error("The payment order could not be saved.");
    razorpayOrderId = savedOrder.razorpayOrderId;
  }
  return NextResponse.json({
    ok: true,
    id: id.toString(),
    payment: { keyId, orderId: razorpayOrderId, amount: Math.round(order.total * 100), currency: "INR" },
    ...(!owner.userId ? { guestTrackingToken: createGuestTrackingToken(id.toString(), owner.email) } : {}),
  });
}

function verifyPackedParcel(
  products: Map<string, ProductDocument>,
  quantities: Map<string, number>,
  quote: ShippingQuote,
) {
  try {
    const parcel = packProducts(
      [...quantities].map(([productId, quantity]) => ({ productId, quantity })),
      [...products.values()],
    );
    if (!sameParcel(parcel, quote.parcel)) {
      throw new OrderError("Product package details changed. Refresh delivery rates and try again.", 409);
    }
  } catch (error) {
    if (error instanceof OrderError) throw error;
    if (error instanceof ProductPackageDetailsError) {
      throw new OrderError("The live delivery quote is no longer available. Please request a new quote.", 409);
    }
    throw new OrderError(error instanceof Error ? error.message : "Product shipping details are incomplete.", 409);
  }
}

async function createWithCompensation(
  db: Db,
  id: ObjectId,
  owner: OrderOwner,
  customer: CheckoutDetails,
  quantities: Map<string, number>,
  shippingSettings: ShippingSettings,
  checkoutFingerprint: string,
  liveShipping?: ShippingQuote,
) {
  const productsCollection = db.collection<ProductDocument>("products");
  const ordersCollection = db.collection<OrderDocument>("orders");
  const ids = [...quantities.keys()].map((key) => new ObjectId(key));
  const docs = await productsCollection.find({ _id: { $in: ids }, active: true }).toArray();
  const { products, items } = validateProducts(docs, quantities);
  if (liveShipping) verifyPackedParcel(products, quantities, liveShipping);
  const reserved: Array<{ id: ObjectId; quantity: number }> = [];

  const rollback = async () => {
    const failures: string[] = [];
    for (const row of [...reserved].reverse()) {
      try {
        const restored = await productsCollection.updateOne({ _id: row.id }, { $inc: { stock: row.quantity }, $set: { updatedAt: new Date() } });
        if (restored.matchedCount !== 1) failures.push(row.id.toString());
      } catch {
        failures.push(row.id.toString());
      }
    }
    if (failures.length) throw new Error(`Could not restore stock for product(s): ${failures.join(", ")}.`);
  };

  try {
    for (const [productId, quantity] of quantities) {
      const product = products.get(productId)!;
      const productObjectId = new ObjectId(productId);
      const updated = await productsCollection.updateOne(
        { _id: productObjectId, active: true, price: product.price, stock: { $gte: quantity } },
        { $inc: { stock: -quantity }, $set: { updatedAt: new Date() } },
      );
      if (updated.matchedCount !== 1) {
        const current = await productsCollection.findOne({ _id: productObjectId });
        if (!current || current.active !== true) throw new OrderError("A product in your cart is no longer available.", 409);
        if (typeof current.stock === "number" && current.stock < quantity) {
          throw new OrderError(current.stock === 0 ? `${current.name} is out of stock.` : `Only ${current.stock} unit(s) of ${current.name} are currently available.`, 409);
        }
        throw new OrderError(`${product.name} price or availability changed. Refresh your cart and try again.`, 409);
      }
      reserved.push({ id: productObjectId, quantity });
    }

    const inserted = await ordersCollection.insertOne(makeOrder(id, owner.userId, customer, items, shippingSettings, checkoutFingerprint, liveShipping));
    if (!inserted.acknowledged) throw new Error("MongoDB did not acknowledge the order write.");
    return { id: inserted.insertedId, duplicate: false };
  } catch (error) {
    if (isDuplicateKey(error)) {
      await rollback();
      const duplicate = await ordersCollection.findOne(ownedOrderFilter(id, owner));
      if (duplicate) {
        assertCheckoutFingerprint(duplicate, checkoutFingerprint);
        return { id, duplicate: true };
      }
      throw error;
    }
    const saved = await ordersCollection.findOne(ownedOrderFilter(id, owner)).catch(() => null);
    if (saved) {
      assertCheckoutFingerprint(saved, checkoutFingerprint);
      return { id, duplicate: true };
    }
    await rollback();
    throw error;
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    getRazorpayKeyId();

    const body: unknown = await request.json();
    if (!isRecord(body) || !isRecord(body.customer) || !Array.isArray(body.items)) {
      return NextResponse.json({ ok: false, message: "Please provide valid customer and order details." }, { status: 400 });
    }
    if (typeof body.idempotencyKey !== "string" || !/^[a-f0-9-]{36}$/i.test(body.idempotencyKey)) {
      return NextResponse.json({ ok: false, message: "Checkout could not be verified. Refresh checkout and try again." }, { status: 400 });
    }

    const customerInput = body.customer;
    const customerEmail = (cleanField(customerInput.email, 254) || session?.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return NextResponse.json({ ok: false, message: "Enter a valid email address for your order." }, { status: 400 });
    }
    const customer: CheckoutDetails = {
      name: cleanField(customerInput.name, 100), phone: cleanField(customerInput.phone, 30), email: customerEmail,
      address: cleanField(customerInput.address, 300), city: cleanField(customerInput.city, 100),
      state: cleanField(customerInput.state, 100), pincode: cleanField(customerInput.pincode, 20), notes: cleanField(customerInput.notes, 1000),
    };
    if (!customer.name || !customer.phone || !customer.address || !customer.city || !customer.state || !customer.pincode || body.items.length === 0 || body.items.length > 50) {
      return NextResponse.json({ ok: false, message: "Please provide valid customer and order details." }, { status: 400 });
    }
    if (!/^\d{6}$/.test(customer.pincode)) {
      return NextResponse.json({ ok: false, message: "Enter a valid 6-digit delivery PIN code." }, { status: 400 });
    }
    if (!(await isIndianPincodeValid(customer.pincode))) {
      throw new OrderError("This PIN code was not found in India Post records. Check it and try again.", 400);
    }

    const quantities = new Map<string, number>();
    for (const raw of body.items) {
      if (!isRecord(raw)) throw new OrderError("An item or quantity is invalid.", 400);
      const { productId, quantity } = raw;
      if (typeof productId !== "string" || !ObjectId.isValid(productId) || !Number.isSafeInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 1000) {
        throw new OrderError("Each product quantity must be a positive whole number.", 400);
      }
      const combined = (quantities.get(productId) || 0) + (quantity as number);
      if (combined > 1000) throw new OrderError("The requested quantity is too large.", 400);
      quantities.set(productId, combined);
    }

    const requestedItems = [...quantities].map(([productId, quantity]) => ({ productId, quantity }));
    const owner: OrderOwner = { ...(session ? { userId: session.userId } : {}), email: customer.email };
    const ownerKey = session?.userId || `guest:${customer.email}`;
    const id = idempotentOrderId(ownerKey, body.idempotencyKey);
    const quote = isShiprocketEnabled() ? readShippingQuote(body.shippingQuote) : null;
    const checkoutFingerprint = getCheckoutFingerprint(ownerKey, customer, requestedItems, quote);
    const db = await getDb();
    const orders = db.collection<OrderDocument>("orders");
    const previous = await orders.findOne(ownedOrderFilter(id, owner));
    if (previous) {
      assertCheckoutFingerprint(previous, checkoutFingerprint);
      return paymentResponse(db, previous._id, owner);
    }

    const shippingSettings = await getShippingSettings();
    let liveShipping: ShippingQuote | undefined;
    if (isShiprocketEnabled()) {
      if (
        !quote ||
        quote.userId !== ownerKey ||
        quote.pincode !== customer.pincode ||
        quote.expiresAt <= Date.now() ||
        !sameShippingItems(quote.items, requestedItems)
      ) {
        throw new OrderError("Your delivery rate expired or no longer matches the order. Refresh the courier rates and try again.", 409);
      }

      const ids = [...quantities.keys()].map((key) => new ObjectId(key));
      const productDocs = await db.collection<ProductDocument>("products")
        .find({ _id: { $in: ids }, active: true })
        .toArray();
      const { products } = validateProducts(productDocs, quantities);
      verifyPackedParcel(products, quantities, quote);
      try {
        const freshRates = await getCourierRates(customer.pincode, quote.parcel);
        const selectedRate = freshRates[0];
        if (
          !selectedRate ||
          selectedRate.courierId !== quote.courierId ||
          selectedRate.amount !== quote.amount ||
          selectedRate.courierName !== quote.courierName
        ) {
          throw new OrderError("The lowest delivery rate changed. Refresh delivery rates and try again.", 409);
        }
      } catch (error) {
        if (error instanceof OrderError) throw error;
        throw new OrderError(error instanceof Error ? error.message : "Could not verify the selected courier. Refresh rates and try again.", 502);
      }
      liveShipping = quote;
    }

    const mongoSession = (await getMongoClient()).startSession();
    let transactionsNotSupported = false;
    try {
      await mongoSession.withTransaction(async () => {
        const prior = await orders.findOne(ownedOrderFilter(id, owner), { session: mongoSession });
        if (prior) {
          assertCheckoutFingerprint(prior, checkoutFingerprint);
          return;
        }

        const productsCollection = db.collection<ProductDocument>("products");
        const ids = [...quantities.keys()].map((key) => new ObjectId(key));
        const docs = await productsCollection.find({ _id: { $in: ids }, active: true }, { session: mongoSession }).toArray();
        const { products, items } = validateProducts(docs, quantities);
        if (liveShipping) verifyPackedParcel(products, quantities, liveShipping);
        for (const [productId, quantity] of quantities) {
          const product = products.get(productId)!;
          const updated = await productsCollection.updateOne(
            { _id: new ObjectId(productId), active: true, price: product.price, stock: { $gte: quantity } },
            { $inc: { stock: -quantity }, $set: { updatedAt: new Date() } },
            { session: mongoSession },
          );
          if (updated.matchedCount !== 1) throw new OrderError(`${product.name} stock or price changed. Refresh your cart and try again.`, 409);
        }
        const inserted = await orders.insertOne(makeOrder(id, owner.userId, customer, items, shippingSettings, checkoutFingerprint, liveShipping), { session: mongoSession });
        if (!inserted.acknowledged) throw new Error("MongoDB did not acknowledge the order write.");
      });
    } catch (error) {
      if (transactionsUnsupported(error)) transactionsNotSupported = true;
      else if (isDuplicateKey(error)) {
        const duplicate = await orders.findOne(ownedOrderFilter(id, owner));
        if (duplicate) {
          assertCheckoutFingerprint(duplicate, checkoutFingerprint);
          return paymentResponse(db, duplicate._id, owner);
        }
        throw error;
      } else throw error;
    } finally {
      await mongoSession.endSession();
    }

    if (transactionsNotSupported) {
      console.warn("MongoDB transactions are unavailable; using atomic stock updates with compensating rollback.");
      const result = await createWithCompensation(db, id, owner, customer, quantities, shippingSettings, checkoutFingerprint, liveShipping);
      return paymentResponse(db, new ObjectId(result.id), owner);
    }
    return paymentResponse(db, id, owner);
  } catch (error) {
    if (error instanceof OrderError) return NextResponse.json({ ok: false, message: error.message }, { status: error.status });
    if (error instanceof IndianPincodeLookupError) {
      console.error("Could not verify the order PIN code:", error);
      return NextResponse.json(
        { ok: false, message: "PIN code verification is temporarily unavailable. Please try again." },
        { status: 503 },
      );
    }
    console.error("Create shop order failed:", error);
    return NextResponse.json({ ok: false, message: "Unable to place your order right now. No order was confirmed; please try again." }, { status: 500 });
  }
}

import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "./mongodb";
import { getRazorpayPayment, refundRazorpayPayment } from "./razorpay";

const RESERVATION_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_ORDERS_PER_RUN = 100;

type ReservationItem = {
  productId: string;
  quantity: number;
};

type PendingOrder = {
  _id: ObjectId;
  items: ReservationItem[];
  createdAt: Date;
  reservationExpiresAt?: Date;
};

function expiredReservationFilter(now: Date) {
  const legacyCutoff = new Date(now.getTime() - RESERVATION_DURATION_MS);
  return {
    paymentStatus: "pending",
    stockReservationStatus: { $ne: "released" },
    $or: [
      { reservationExpiresAt: { $lte: now } },
      { reservationExpiresAt: { $exists: false }, createdAt: { $lte: legacyCutoff } },
    ],
  };
}

export async function releaseExpiredOrderReservation(orderId: ObjectId, now = new Date()) {
  const client = await getMongoClient();
  const db = await getDb();
  const session = client.startSession();

  try {
    return await session.withTransaction(async () => {
      const orders = db.collection<PendingOrder & {
        paymentStatus: string;
        stockReservationStatus?: string;
        updatedAt?: Date;
      }>("orders");
      const order = await orders.findOne(
        { _id: orderId, ...expiredReservationFilter(now) },
        { session },
      );
      if (!order) return false;

      const released = await orders.updateOne(
        { _id: orderId, ...expiredReservationFilter(now) },
        {
          $set: {
            paymentStatus: "expired",
            stockReservationStatus: "released",
            reservationExpiresAt: order.reservationExpiresAt || new Date(order.createdAt.getTime() + RESERVATION_DURATION_MS),
            updatedAt: now,
          },
        },
        { session },
      );
      if (released.matchedCount !== 1) return false;

      const products = db.collection("products");
      for (const item of order.items) {
        if (
          !ObjectId.isValid(item.productId) ||
          !Number.isSafeInteger(item.quantity) ||
          item.quantity < 1
        ) {
          throw new Error(`Cannot release invalid item reservation for order ${orderId.toString()}.`);
        }
        const restored = await products.updateOne(
          { _id: new ObjectId(item.productId) },
          { $inc: { stock: item.quantity }, $set: { updatedAt: now } },
          { session },
        );
        if (restored.matchedCount !== 1) {
          console.warn(`Skipped stock restoration for deleted product ${item.productId} on expired order ${orderId.toString()}.`);
        }
      }

      return true;
    });
  } finally {
    await session.endSession();
  }
}

export async function releaseExpiredOrderReservations(now = new Date()) {
  const db = await getDb();
  const candidates = await db.collection<PendingOrder>("orders")
    .find(expiredReservationFilter(now), { projection: { _id: 1 } })
    .sort({ createdAt: 1 })
    .limit(MAX_ORDERS_PER_RUN)
    .toArray();

  let released = 0;
  for (const order of candidates) {
    if (await releaseExpiredOrderReservation(order._id, now)) released += 1;
  }
  return released;
}

export async function refundExpiredOrderPayment(orderId: ObjectId, paymentId: string) {
  const db = await getDb();
  const orders = db.collection<{
    _id: ObjectId;
    total: number;
    paymentStatus?: string;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    paymentMethod?: string;
  }>("orders");
  const order = await orders.findOne({ _id: orderId });
  if (!order) throw new Error(`Could not find order ${orderId.toString()} for late-payment refund.`);
  if (order.paymentStatus === "paid") return;
  if (order.paymentStatus === "refunded" && order.razorpayPaymentId === paymentId) return;

  const now = new Date();
  const staleClaimBefore = new Date(now.getTime() - 2 * 60 * 1000);
  const claim = await orders.updateOne(
    {
      _id: orderId,
      $or: [
        { paymentStatus: { $in: ["pending", "expired"] } },
        { paymentStatus: "refund_pending", refundPendingAt: { $lte: staleClaimBefore } },
      ],
    },
    {
      $set: {
        paymentStatus: "refund_pending",
        razorpayPaymentId: paymentId,
        refundPendingAt: now,
      },
    },
  );
  if (claim.matchedCount !== 1) {
    const current = await orders.findOne({ _id: orderId });
    if (current?.paymentStatus === "paid" || current?.paymentStatus === "refunded") return;
    throw new Error(`A refund is already being processed for order ${orderId.toString()}.`);
  }

  const payment = await getRazorpayPayment(paymentId);
  if (
    payment.order_id !== order.razorpayOrderId ||
    payment.amount !== Math.round(order.total * 100) ||
    payment.status !== "captured"
  ) {
    throw new Error(`Captured payment details do not match expired order ${orderId.toString()}.`);
  }

  const remainingAmount = payment.amount - payment.amount_refunded;
  const refund = remainingAmount <= 0
    ? null
    : await refundRazorpayPayment(paymentId, remainingAmount);
  if (refund?.status === "failed") {
    throw new Error(`Razorpay could not refund late payment ${paymentId}.`);
  }
  await orders.updateOne(
    { _id: orderId, paymentStatus: "refund_pending", razorpayPaymentId: paymentId },
    {
      $set: {
        paymentStatus: "refunded",
        paymentMethod: payment.method,
        ...(refund ? { razorpayRefundId: refund.id } : {}),
        updatedAt: new Date(),
      },
      $unset: { refundPendingAt: "" },
    },
  );
}

export function getReservationExpiry(createdAt: Date) {
  return new Date(createdAt.getTime() + RESERVATION_DURATION_MS);
}

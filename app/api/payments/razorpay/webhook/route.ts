import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { getReservationExpiry, refundExpiredOrderPayment, releaseExpiredOrderReservation } from "@/lib/order-reservations";
import { sendPaidStoreOrderEmails } from "@/lib/order-email";
import type { CheckoutDetails } from "@/types";

export const runtime = "nodejs";

type CapturedPayment = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  method?: string;
};

type StoreOrder = {
  _id: ObjectId;
  userId?: string;
  total: number;
  paymentStatus?: string;
  paymentMethod?: string;
  stockReservationStatus?: string;
  reservationExpiresAt?: Date;
  createdAt: Date;
  razorpayPaymentId?: string;
  customer: CheckoutDetails;
  items: { name: string; quantity: number; price: number }[];
  subtotal: number;
  shipping: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: Request) {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) throw new Error("RAZORPAY_WEBHOOK_SECRET is not configured.");

    const signature = request.headers.get("x-razorpay-signature");
    const rawBody = await request.text();
    if (!signature || !/^[a-f0-9]{64}$/i.test(signature)) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }

    const expected = createHmac("sha256", secret).update(rawBody).digest();
    const supplied = Buffer.from(signature, "hex");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }

    const event: unknown = JSON.parse(rawBody);
    if (!isRecord(event) || event.event !== "payment.captured") {
      return NextResponse.json({ ok: true });
    }
    if (
      !isRecord(event.payload) ||
      !isRecord(event.payload.payment) ||
      !isRecord(event.payload.payment.entity)
    ) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }

    const payment = event.payload.payment.entity as Partial<CapturedPayment>;
    if (
      typeof payment.id !== "string" ||
      typeof payment.order_id !== "string" ||
      typeof payment.amount !== "number" ||
      payment.currency !== "INR" ||
      payment.status !== "captured"
    ) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }

    const orders = (await getDb()).collection<StoreOrder>("orders");
    const order = await orders.findOne({
      razorpayOrderId: payment.order_id,
    });
    if (!order) return NextResponse.json({ ok: true });

    if (Math.round(Number(order.total) * 100) !== payment.amount) {
      console.error("Razorpay webhook amount does not match the saved order.", payment.order_id);
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    if (order.paymentStatus === "paid") {
      await sendPaidStoreOrderEmails({
        id: order._id.toString(),
        userId: order.userId,
        customer: order.customer,
        items: order.items,
        subtotal: order.subtotal,
        shipping: order.shipping,
        total: order.total,
        paymentMethod: order.paymentMethod === "upi" || order.paymentMethod === "card"
          ? order.paymentMethod
          : undefined,
      });
      return NextResponse.json({ ok: true });
    }
    if (order.paymentStatus === "refunded" && order.razorpayPaymentId === payment.id) {
      return NextResponse.json({ ok: true });
    }

    const expiresAt = order.reservationExpiresAt ?? getReservationExpiry(new Date(order.createdAt));
    if (
      order.paymentStatus === "expired" ||
      order.stockReservationStatus === "released" ||
      expiresAt <= new Date()
    ) {
      await releaseExpiredOrderReservation(order._id);
      await refundExpiredOrderPayment(order._id, payment.id);
      return NextResponse.json({ ok: true });
    }

    const updated = await orders.updateOne(
      {
        _id: order._id,
        paymentStatus: "pending",
        stockReservationStatus: { $ne: "released" },
        razorpayOrderId: payment.order_id,
      },
      {
        $set: {
          paymentStatus: "paid",
          stockReservationStatus: "consumed",
          ...(payment.method === "upi" || payment.method === "card" ? { paymentMethod: payment.method } : {}),
          razorpayPaymentId: payment.id,
          updatedAt: new Date(),
        },
      },
    );
    if (updated.matchedCount !== 1) {
      const current = await orders.findOne({ _id: order._id });
      if (current?.paymentStatus === "paid" && current.razorpayPaymentId === payment.id) {
        await sendPaidStoreOrderEmails({
          id: current._id.toString(),
          userId: current.userId,
          customer: current.customer,
          items: current.items,
          subtotal: current.subtotal,
          shipping: current.shipping,
          total: current.total,
          paymentMethod: current.paymentMethod === "upi" || current.paymentMethod === "card"
            ? current.paymentMethod
            : undefined,
        });
        return NextResponse.json({ ok: true });
      }
      await refundExpiredOrderPayment(order._id, payment.id);
      return NextResponse.json({ ok: true });
    }

    await sendPaidStoreOrderEmails({
      id: order._id.toString(),
      userId: order.userId,
      customer: order.customer,
      items: order.items,
      subtotal: order.subtotal,
      shipping: order.shipping,
      total: order.total,
      paymentMethod: payment.method === "upi" || payment.method === "card"
        ? payment.method
        : undefined,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Razorpay webhook processing failed:", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

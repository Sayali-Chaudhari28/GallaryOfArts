import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { getSession } from "@/lib/auth";
import { captureRazorpayPayment, getRazorpayPayment } from "@/lib/razorpay";

export const runtime = "nodejs";

type OrderDocument = {
  _id: ObjectId;
  userId: string;
  total: number;
  paymentMethod?: string;
  paymentStatus?: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ ok: false, message: "Please sign in to verify this payment." }, { status: 401 });

    const body: unknown = await request.json();
    if (
      !isRecord(body) ||
      typeof body.orderId !== "string" ||
      !ObjectId.isValid(body.orderId) ||
      typeof body.razorpayPaymentId !== "string" ||
      typeof body.razorpaySignature !== "string"
    ) {
      return NextResponse.json({ ok: false, message: "The payment verification details are invalid." }, { status: 400 });
    }

    const db = await getDb();
    const orders = db.collection<OrderDocument>("orders");
    const orderId = new ObjectId(body.orderId);
    const order = await orders.findOne({ _id: orderId, userId: session.userId });
    if (!order || order.paymentMethod !== "upi" || !order.razorpayOrderId) {
      return NextResponse.json({ ok: false, message: "No matching UPI order was found." }, { status: 404 });
    }
    if (order.paymentStatus === "paid" && order.razorpayPaymentId === body.razorpayPaymentId) {
      return NextResponse.json({ ok: true });
    }

    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) throw new Error("RAZORPAY_KEY_SECRET is not configured.");
    const expected = createHmac("sha256", secret)
      .update(`${order.razorpayOrderId}|${body.razorpayPaymentId}`)
      .digest();
    const supplied = Buffer.from(body.razorpaySignature, "hex");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return NextResponse.json({ ok: false, message: "Razorpay signature verification failed." }, { status: 400 });
    }

    const amount = Math.round(order.total * 100);
    let payment = await getRazorpayPayment(body.razorpayPaymentId);
    if (
      payment.order_id !== order.razorpayOrderId ||
      payment.amount !== amount ||
      payment.currency !== "INR"
    ) {
      return NextResponse.json({ ok: false, message: "The gateway payment does not match this order." }, { status: 400 });
    }
    if (payment.status === "authorized") {
      payment = await captureRazorpayPayment(payment.id, amount);
    }
    if (payment.status !== "captured") {
      return NextResponse.json({ ok: false, message: "Payment has not been captured yet. Please try again shortly." }, { status: 409 });
    }

    const updated = await orders.updateOne(
      { _id: orderId, userId: session.userId, paymentStatus: "pending", razorpayOrderId: payment.order_id },
      { $set: { paymentStatus: "paid", razorpayPaymentId: payment.id, updatedAt: new Date() } },
    );
    if (updated.matchedCount !== 1) {
      const current = await orders.findOne({ _id: orderId, userId: session.userId });
      if (current?.paymentStatus !== "paid" || current.razorpayPaymentId !== payment.id) {
        return NextResponse.json({ ok: false, message: "The order payment status could not be updated." }, { status: 409 });
      }
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Verify Razorpay payment failed:", error);
    return NextResponse.json({ ok: false, message: "We could not verify your payment right now. Please try again or contact the shop." }, { status: 500 });
  }
}

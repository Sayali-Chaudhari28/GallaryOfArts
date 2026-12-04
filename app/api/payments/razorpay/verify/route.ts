import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { getSession } from "@/lib/auth";
import { captureRazorpayPayment, getRazorpayPayment } from "@/lib/razorpay";
import { getReservationExpiry, refundExpiredOrderPayment, releaseExpiredOrderReservation } from "@/lib/order-reservations";
import { sendPaidStoreOrderEmails } from "@/lib/order-email";
import { verifyGuestTrackingToken } from "@/lib/guest-order-tracking";
import type { CheckoutDetails } from "@/types";

export const runtime = "nodejs";

type OrderDocument = {
  _id: ObjectId;
  userId?: string;
  total: number;
  paymentMethod?: string;
  paymentStatus?: string;
  stockReservationStatus?: string;
  reservationExpiresAt?: Date;
  createdAt: Date;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  razorpayRefundId?: string;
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
    const session = await getSession();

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
    const order = await orders.findOne({ _id: orderId });
    const authenticatedOwner = Boolean(session && order?.userId === session.userId);
    const guestOwner = Boolean(
      order &&
      !order.userId &&
      verifyGuestTrackingToken(orderId.toString(), order.customer.email, body.guestTrackingToken),
    );
    if (!order || (!authenticatedOwner && !guestOwner)) {
      return NextResponse.json({ ok: false, message: "No matching payment order was found." }, { status: 404 });
    }
    if ((order.paymentMethod !== "upi" && order.paymentMethod !== "card") || !order.razorpayOrderId) {
      return NextResponse.json({ ok: false, message: "No matching payment order was found." }, { status: 404 });
    }
    if (order.paymentStatus === "paid" && order.razorpayPaymentId === body.razorpayPaymentId) {
      try {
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
      } catch (error) {
        console.error("Could not send paid order notification emails:", error);
      }
      return NextResponse.json({ ok: true });
    }
    if (order.paymentStatus === "refunded") {
      return NextResponse.json({ ok: false, message: "This payment has already been refunded because its stock reservation expired." }, { status: 409 });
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
      payment.currency !== "INR" ||
      (payment.method !== "upi" && payment.method !== "card")
    ) {
      return NextResponse.json({ ok: false, message: "The gateway payment does not match this order." }, { status: 400 });
    }

    const expiresAt = order.reservationExpiresAt ?? getReservationExpiry(order.createdAt);
    const reservationExpired = order.paymentStatus === "expired"
      || order.stockReservationStatus === "released"
      || expiresAt <= new Date();
    if (reservationExpired) {
      await releaseExpiredOrderReservation(orderId);
      if (payment.status === "captured") {
        await refundExpiredOrderPayment(orderId, payment.id);
        return NextResponse.json(
          { ok: false, message: "The 24-hour reservation expired. Razorpay received the payment, so a refund has been initiated." },
          { status: 409 },
        );
      }
      return NextResponse.json(
        { ok: false, message: "The 24-hour payment reservation expired. Please return to your cart and place the order again." },
        { status: 410 },
      );
    }

    if (payment.status === "authorized") {
      payment = await captureRazorpayPayment(payment.id, amount);
    }
    if (payment.status !== "captured") {
      return NextResponse.json({ ok: false, message: "Payment has not been captured yet. Please try again shortly." }, { status: 409 });
    }

    const updated = await orders.updateOne(
      {
        _id: orderId,
        ...(order.userId ? { userId: order.userId } : { userId: { $exists: false } }),
        paymentStatus: "pending",
        razorpayOrderId: payment.order_id,
      },
      {
        $set: {
          paymentStatus: "paid",
          paymentMethod: payment.method === "upi" || payment.method === "card"
            ? payment.method
            : undefined,
          stockReservationStatus: "consumed",
          razorpayPaymentId: payment.id,
          updatedAt: new Date(),
        },
      },
    );
    if (updated.matchedCount !== 1) {
      const current = await orders.findOne({
        _id: orderId,
        ...(order.userId ? { userId: order.userId } : { userId: { $exists: false } }),
      });
      if (current?.paymentStatus === "paid" && current.razorpayPaymentId === payment.id) {
        try {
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
        } catch (error) {
          console.error("Could not send paid order notification emails:", error);
        }
        return NextResponse.json({ ok: true });
      }
      if (payment.status === "captured") {
        await refundExpiredOrderPayment(orderId, payment.id);
        return NextResponse.json(
          { ok: false, message: "The reservation expired while payment was processing. A refund has been initiated." },
          { status: 409 },
        );
      }
      return NextResponse.json({ ok: false, message: "The order payment status could not be updated." }, { status: 409 });
    }

    try {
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
    } catch (error) {
      console.error("Payment succeeded, but order notification emails could not be sent:", error);
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Verify Razorpay payment failed:", error);
    return NextResponse.json({ ok: false, message: "We could not verify your payment right now. Please try again or contact the shop." }, { status: 500 });
  }
}

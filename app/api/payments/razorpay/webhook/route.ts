import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongodb";

export const runtime = "nodejs";

type CapturedPayment = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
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

    const orders = (await getDb()).collection("orders");
    const order = await orders.findOne({
      razorpayOrderId: payment.order_id,
      paymentMethod: "upi",
    });
    if (!order) return NextResponse.json({ ok: true });

    if (Math.round(Number(order.total) * 100) !== payment.amount) {
      console.error("Razorpay webhook amount does not match the saved order.", payment.order_id);
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    if (order.paymentStatus === "paid") {
      return NextResponse.json({ ok: true });
    }

    await orders.updateOne(
      { _id: order._id, paymentStatus: "pending", razorpayOrderId: payment.order_id },
      { $set: { paymentStatus: "paid", razorpayPaymentId: payment.id, updatedAt: new Date() } },
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Razorpay webhook processing failed:", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

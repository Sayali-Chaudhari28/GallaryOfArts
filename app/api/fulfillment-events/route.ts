import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";

export const runtime = "nodejs";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function equalSecret(actual: string, expected: string) {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function POST(request: Request) {
  const secret = process.env.SHIPROCKET_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ message: "Tracking webhook is not configured." }, { status: 503 });
  const supplied = request.headers.get("x-api-key") || "";
  if (!equalSecret(supplied, secret)) return NextResponse.json({ message: "Unauthorized." }, { status: 401 });

  try {
    const body: unknown = await request.json();
    if (!isRecord(body)) return NextResponse.json({ message: "Invalid tracking event." }, { status: 400 });
    const orderRefs = [body.channel_order_id, body.order_id, body.orderId]
      .filter((value): value is string | number => typeof value === "string" || typeof value === "number")
      .map(String);
    const shipmentId = body.shipment_id === undefined ? "" : String(body.shipment_id);
    const awb = [body.awb, body.awb_code].find((value): value is string => typeof value === "string" && Boolean(value.trim()));
    const status = [body.current_status, body.currentStatus, body.shipment_status, body.status]
      .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
    if (!orderRefs.length && !shipmentId) return NextResponse.json({ message: "The tracking event has no order or shipment reference." }, { status: 400 });

    const lookup: Record<string, unknown>[] = [];
    for (const reference of orderRefs) {
      lookup.push({ shiprocketOrderId: reference });
      if (ObjectId.isValid(reference)) lookup.push({ _id: new ObjectId(reference) });
    }
    if (shipmentId) lookup.push({ shiprocketShipmentId: shipmentId });
    const db = await getDb();
    const orders = db.collection("orders");
    const order = await orders.findOne({ $or: lookup }, { projection: { status: 1 } });
    if (!order) return NextResponse.json({ message: "No matching order was found for this tracking event." }, { status: 404 });

    const normalized = (status || "").toLowerCase();
    const nextOrderStatus = normalized.includes("cancel") || normalized.includes("rto")
        ? "cancelled"
        : normalized.includes("deliver")
          ? "delivered"
          : ["transit", "out for delivery", "shipped", "picked up", "manifested"].some((part) => normalized.includes(part))
            ? "shipped"
            : undefined;
    const set: Record<string, unknown> = {
      updatedAt: new Date(),
      ...(status ? { deliveryTrackingStatus: status.slice(0, 120) } : {}),
      ...(shipmentId ? { shiprocketShipmentId: shipmentId } : {}),
      ...(awb ? { shiprocketAwb: awb.slice(0, 80) } : {}),
      ...(typeof body.courier_name === "string" ? { shippingCourierName: body.courier_name.slice(0, 120) } : {}),
    };
    if (nextOrderStatus && !["cancelled", "delivered"].includes(String(order.status || "").toLowerCase())) {
      set.status = nextOrderStatus;
    }
    await orders.updateOne({ _id: order._id }, { $set: set });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Delivery tracking webhook failed:", error);
    return NextResponse.json({ message: "Could not process the tracking event." }, { status: 500 });
  }
}

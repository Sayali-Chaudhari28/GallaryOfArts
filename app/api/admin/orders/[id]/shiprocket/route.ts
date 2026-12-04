import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { requireOwner } from "@/lib/permissions";
import {
  isShiprocketEnabled,
  requireShiprocketConfiguration,
  shiprocketRequest,
  ShiprocketRequestError,
} from "@/lib/shiprocket";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };
type OrderForShipment = {
  _id: ObjectId;
  status: string;
  paymentStatus: string;
  paymentMethod?: string;
  customer: {
    name: string;
    phone: string;
    email: string;
    address: string;
    city: string;
    state: string;
    pincode: string;
  };
  items: Array<{ productId: string; name: string; quantity: number; price: number }>;
  subtotal: number;
  shipping: number;
  createdAt: Date;
  shippingProvider?: string;
  shippingCourierId?: number;
  shippingCourierName?: string;
  shippingParcel?: { weight: number; length: number; breadth: number; height: number };
  shiprocketOrderId?: string;
  shiprocketShipmentId?: string;
  shiprocketAwb?: string;
  shiprocketBookingStartedAt?: Date;
  shiprocketPickupRequestedAt?: Date;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function responseData(value: Record<string, unknown>) {
  const outer = isRecord(value.response) ? value.response : value;
  return isRecord(outer.data) ? outer.data : outer;
}

export async function POST(_request: Request, context: RouteContext) {
  try {
    const owner = await requireOwner();
    if (!owner) return NextResponse.json({ message: "Owner access required." }, { status: 403 });
    if (!isShiprocketEnabled()) return NextResponse.json({ message: "Shiprocket shipment booking is not enabled." }, { status: 409 });

    const { id } = await context.params;
    if (!ObjectId.isValid(id)) return NextResponse.json({ message: "Invalid order ID." }, { status: 400 });
    const config = requireShiprocketConfiguration();
    const db = await getDb();
    const orders = db.collection<OrderForShipment>("orders");
    let order = await orders.findOne({ _id: new ObjectId(id) });
    if (!order) return NextResponse.json({ message: "Order not found." }, { status: 404 });
    if (order.paymentStatus !== "paid") {
      return NextResponse.json({ message: "Only paid orders can be sent to Shiprocket." }, { status: 409 });
    }
    if (order.status === "cancelled") return NextResponse.json({ message: "Cancelled orders cannot be booked for delivery." }, { status: 409 });
    if (order.shippingProvider !== "shiprocket" || !order.shippingCourierId || !order.shippingParcel) {
      return NextResponse.json({ message: "This order does not have a Shiprocket courier and parcel selection." }, { status: 409 });
    }

    if (!order.shiprocketShipmentId) {
      const bookingStartedAt = new Date();
      const claimed = await orders.updateOne(
        {
          _id: order._id,
          paymentStatus: "paid",
          shiprocketShipmentId: { $exists: false },
          shiprocketBookingStartedAt: { $exists: false },
        },
        { $set: { shiprocketBookingStartedAt: bookingStartedAt, updatedAt: bookingStartedAt } },
      );
      if (claimed.matchedCount !== 1) {
        order = await orders.findOne({ _id: order._id });
        if (!order?.shiprocketShipmentId) {
          return NextResponse.json(
            { message: "Shipment creation is already in progress or needs reconciliation in Shiprocket. Check the Shiprocket dashboard before retrying." },
            { status: 409 },
          );
        }
      } else {
        try {
          const [billingCustomerName, ...lastName] = order.customer.name.trim().split(/\s+/);
          const created = await shiprocketRequest("/orders/create/adhoc", {
            method: "POST",
            body: JSON.stringify({
              order_id: order._id.toString(),
              order_date: order.createdAt.toISOString(),
              pickup_location: config.pickupLocation,
              billing_customer_name: billingCustomerName || order.customer.name,
              billing_last_name: lastName.join(" "),
              billing_address: order.customer.address,
              billing_city: order.customer.city,
              billing_pincode: order.customer.pincode,
              billing_state: order.customer.state,
              billing_country: "India",
              billing_email: order.customer.email,
              billing_phone: order.customer.phone.replace(/\D/g, ""),
              shipping_is_billing: true,
              order_items: order.items.map((item) => ({
                name: item.name,
                sku: item.productId,
                units: item.quantity,
                selling_price: String(item.price),
                discount: "",
                tax: "",
                hsn: "",
              })),
              payment_method: "Prepaid",
              shipping_charges: order.shipping,
              giftwrap_charges: 0,
              transaction_charges: 0,
              total_discount: 0,
              sub_total: order.subtotal,
              length: order.shippingParcel.length,
              breadth: order.shippingParcel.breadth,
              height: order.shippingParcel.height,
              weight: order.shippingParcel.weight,
            }),
          });
          const createdOrderId = created.order_id;
          const shipmentId = created.shipment_id;
          const numericShipmentId = Number(shipmentId);
          if (!Number.isSafeInteger(numericShipmentId) || numericShipmentId < 1) {
            throw new Error("Shiprocket created the order but did not return a valid shipment ID.");
          }
          const update = await orders.updateOne(
            {
              _id: order._id,
              paymentStatus: "paid",
              shiprocketBookingStartedAt: bookingStartedAt,
              shiprocketShipmentId: { $exists: false },
            },
            {
              $set: {
                shiprocketOrderId: createdOrderId === undefined ? "" : String(createdOrderId),
                shiprocketShipmentId: String(numericShipmentId),
                updatedAt: new Date(),
              },
              $unset: { shiprocketBookingStartedAt: "" },
            },
          );
          if (update.matchedCount !== 1) {
            throw new Error("Shiprocket created a shipment, but it could not be saved to the order. Reconcile this shipment in the Shiprocket dashboard before retrying.");
          }
          order.shiprocketShipmentId = String(numericShipmentId);
          order.shiprocketOrderId = createdOrderId === undefined ? "" : String(createdOrderId);
          order.shiprocketBookingStartedAt = undefined;
        } catch (error) {
          if (error instanceof ShiprocketRequestError && error.status >= 400 && error.status < 500) {
            await orders.updateOne(
              { _id: order._id, shiprocketBookingStartedAt: bookingStartedAt },
              { $unset: { shiprocketBookingStartedAt: "" } },
            );
          }
          throw error;
        }
      }
    }

    if (!order.shiprocketAwb) {
      const assigned = await shiprocketRequest("/courier/assign/awb", {
        method: "POST",
        body: JSON.stringify({
          shipment_id: order.shiprocketShipmentId,
          courier_id: order.shippingCourierId,
        }),
      });
      const assignedData = responseData(assigned);
      if (typeof assignedData.awb_code !== "string" || !assignedData.awb_code.trim()) {
        throw new Error("Shiprocket accepted the courier assignment but has not returned an AWB yet. Contact Shiprocket support before retrying to avoid duplicate assignment.");
      }
      order.shiprocketAwb = assignedData.awb_code;
      if (typeof assignedData.courier_name === "string") order.shippingCourierName = assignedData.courier_name;
      await orders.updateOne(
        { _id: order._id },
        { $set: { shiprocketAwb: order.shiprocketAwb, shippingCourierName: order.shippingCourierName, updatedAt: new Date() } },
      );
    }

    if (!order.shiprocketPickupRequestedAt) {
      const shipmentId = Number(order.shiprocketShipmentId);
      if (!Number.isSafeInteger(shipmentId) || shipmentId < 1) {
        throw new Error("The saved Shiprocket shipment ID is invalid.");
      }
      const pickup = await shiprocketRequest("/courier/generate/pickup", {
        method: "POST",
        body: JSON.stringify({ shipment_id: [shipmentId] }),
      });
      if (Number(pickup.pickup_status) !== 1) {
        throw new Error("The AWB is assigned, but Shiprocket did not confirm the pickup request. Retry booking to request pickup.");
      }
      const requestedAt = new Date();
      await orders.updateOne(
        { _id: order._id },
        { $set: { shiprocketPickupRequestedAt: requestedAt, updatedAt: requestedAt } },
      );
      order.shiprocketPickupRequestedAt = requestedAt;
    }

    return NextResponse.json({
      ok: true,
      awb: order.shiprocketAwb,
      courier: order.shippingCourierName,
      pickupRequested: true,
    });
  } catch (error) {
    console.error("Shiprocket order booking failed:", error);
    return NextResponse.json(
      { message: error instanceof Error ? error.message : "Could not book this Shiprocket shipment." },
      { status: 502 },
    );
  }
}

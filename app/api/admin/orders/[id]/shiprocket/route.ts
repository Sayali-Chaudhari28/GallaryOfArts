import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { requireOwner } from "@/lib/permissions";
import {
  getCourierRates,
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
  shippingEstimatedDelivery?: string;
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
  let current = isRecord(value.response) ? value.response : value;
  const resolved = { ...current };
  for (let depth = 0; depth < 4 && isRecord(current.data); depth += 1) {
    current = current.data;
    Object.assign(resolved, current);
  }
  return resolved;
}

function redactProviderResponse(value: unknown, customer: OrderForShipment["customer"], key = "", depth = 0): unknown {
  if (/(address|customer|email|phone|mobile|name|pincode|postcode|token|password|secret)/i.test(key)) {
    return "[REDACTED]";
  }
  if (depth >= 5) return "[TRUNCATED]";
  if (typeof value === "string") {
    const isShipmentIdentifier = /^(order_id|shipment_id|awb_code)$/i.test(key);
    const sensitiveValues = [
      customer.name,
      customer.phone,
      customer.email,
      customer.address,
      customer.city,
      customer.state,
      customer.pincode,
    ].filter((entry) => entry.trim().length >= 3);
    let safeValue = value
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED_EMAIL]");
    if (!isShipmentIdentifier) {
      safeValue = safeValue.replace(/\+?\d[\d\s().-]{8,}\d/g, "[REDACTED_NUMBER]");
    }
    for (const sensitiveValue of sensitiveValues) {
      const escaped = sensitiveValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      safeValue = safeValue.replace(new RegExp(escaped, "gi"), "[REDACTED]");
    }
    return safeValue.slice(0, 1000);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => redactProviderResponse(entry, customer, key, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).slice(0, 40).map(([childKey, childValue]) => [
        childKey,
        redactProviderResponse(childValue, customer, childKey, depth + 1),
      ]),
    );
  }
  return value;
}

function roundCurrency(amount: number) {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function formatShiprocketOrderDate(date: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: string) => parts.find((value) => value.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
}

export async function POST(_request: Request, context: RouteContext) {
  let orderId: string | undefined;
  let bookingStep = "authorize";
  let customerForLogs: OrderForShipment["customer"] | undefined;
  try {
    const owner = await requireOwner();
    if (!owner) return NextResponse.json({ message: "Owner access required." }, { status: 403 });
    if (!isShiprocketEnabled()) return NextResponse.json({ message: "Shiprocket shipment booking is not enabled." }, { status: 409 });

    const { id } = await context.params;
    orderId = id;
    if (!ObjectId.isValid(id)) return NextResponse.json({ message: "Invalid order ID." }, { status: 400 });
    bookingStep = "load_order";
    const config = requireShiprocketConfiguration();
    const db = await getDb();
    const orders = db.collection<OrderForShipment>("orders");
    let order = await orders.findOne({ _id: new ObjectId(id) });
    if (!order) return NextResponse.json({ message: "Order not found." }, { status: 404 });
    customerForLogs = order.customer;
    if (order.paymentStatus !== "paid") {
      return NextResponse.json({ message: "Only paid orders can be sent to Shiprocket." }, { status: 409 });
    }
    if (order.status === "cancelled") return NextResponse.json({ message: "Cancelled orders cannot be booked for delivery." }, { status: 409 });
    if (order.shippingProvider !== "shiprocket" || !order.shippingCourierId || !order.shippingParcel) {
      return NextResponse.json({ message: "This order does not have a Shiprocket courier and parcel selection." }, { status: 409 });
    }

    console.info("Shiprocket booking preflight passed", {
      orderId,
      paymentStatus: order.paymentStatus,
      shippingProvider: order.shippingProvider,
      courierId: order.shippingCourierId,
      hasProviderOrderId: Boolean(order.shiprocketOrderId),
      hasShipmentId: Boolean(order.shiprocketShipmentId),
      hasAwb: Boolean(order.shiprocketAwb),
      bookingMarkerPresent: Boolean(order.shiprocketBookingStartedAt),
      parcel: order.shippingParcel,
    });

    if (!order.shiprocketPickupRequestedAt && order.shippingEstimatedDelivery) {
      const estimateCleared = await orders.updateOne(
        {
          _id: order._id,
          $or: [
            { shiprocketPickupRequestedAt: { $exists: false } },
            { shiprocketPickupRequestedAt: null },
          ],
        },
        { $unset: { shippingEstimatedDelivery: "" }, $set: { updatedAt: new Date() } },
      );
      if (estimateCleared.matchedCount === 1) {
        order.shippingEstimatedDelivery = undefined;
      } else {
        order = await orders.findOne({ _id: order._id });
        if (!order) throw new Error("The order disappeared while refreshing its delivery estimate.");
      }
    }

    if (!order.shiprocketShipmentId) {
      const bookingStartedAt = new Date();
      bookingStep = "claim_booking";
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
          console.warn("Shiprocket booking blocked by an existing booking marker", {
            orderId,
            bookingStartedAt: order?.shiprocketBookingStartedAt?.toISOString(),
            hasShipmentId: false,
          });
          return NextResponse.json(
            { message: "Shipment creation is already in progress or needs reconciliation in Shiprocket. Check the Shiprocket dashboard before retrying." },
            { status: 409 },
          );
        }
      } else {
        console.info("Shiprocket booking lock acquired", {
          orderId,
          bookingStartedAt: bookingStartedAt.toISOString(),
        });
        let providerOrderIdReceived = false;
        let explicitPickupLocationRejection = false;
        try {
          const [billingCustomerName, ...lastName] = order.customer.name.trim().split(/\s+/);
          bookingStep = "create_order";
          const orderDate = formatShiprocketOrderDate(order.createdAt);
          const billingPhone = order.customer.phone.replace(/\D/g, "").slice(-10);
          console.info("Shiprocket create-order request prepared", {
            orderId,
            orderDate,
            pickupLocationConfigured: Boolean(config.pickupLocation),
            pickupLocationLength: config.pickupLocation.length,
            itemCount: order.items.length,
            items: order.items.map((item) => ({
              units: item.quantity,
              sellingPrice: roundCurrency(item.price).toFixed(2),
            })),
            billingPhoneDigitCount: billingPhone.length,
            subtotal: roundCurrency(order.subtotal),
            shippingCharges: roundCurrency(order.shipping),
            parcel: order.shippingParcel,
          });
          const created = await shiprocketRequest("/orders/create/adhoc", {
            method: "POST",
            body: JSON.stringify({
              order_id: order._id.toString(),
              order_date: orderDate,
              pickup_location: config.pickupLocation,
              billing_customer_name: billingCustomerName || order.customer.name,
              billing_last_name: lastName.join(" ") || ".",
              billing_address: order.customer.address,
              billing_city: order.customer.city,
              billing_pincode: order.customer.pincode,
              billing_state: order.customer.state,
              billing_country: "India",
              billing_email: order.customer.email,
              billing_phone: billingPhone,
              shipping_is_billing: true,
              order_items: order.items.map((item) => ({
                name: item.name,
                sku: item.productId,
                units: item.quantity,
                selling_price: roundCurrency(item.price).toFixed(2),
                discount: "",
                tax: "",
                hsn: "",
              })),
              payment_method: "Prepaid",
              shipping_charges: roundCurrency(order.shipping),
              giftwrap_charges: 0,
              transaction_charges: 0,
              total_discount: 0,
              sub_total: roundCurrency(order.subtotal),
              length: order.shippingParcel.length,
              breadth: order.shippingParcel.breadth,
              height: order.shippingParcel.height,
              weight: order.shippingParcel.weight,
            }),
          }, { orderId });
          const createdData = responseData(created);
          const createdOrderId = createdData.order_id ?? created.order_id;
          const shiprocketOrderId = typeof createdOrderId === "string" || typeof createdOrderId === "number"
            ? String(createdOrderId)
            : "";
          providerOrderIdReceived = Boolean(shiprocketOrderId);
          const shipmentId = createdData.shipment_id ?? created.shipment_id;
          const numericShipmentId = typeof shipmentId === "number" || (typeof shipmentId === "string" && shipmentId.trim())
            ? Number(shipmentId)
            : Number.NaN;
          const providerMessage = typeof created.message === "string" ? created.message : "";
          const nestedProviderMessage = typeof createdData.message === "string" ? createdData.message : "";
          const safeProviderMessage = redactProviderResponse(providerMessage, order.customer, "message");
          console.info("Shiprocket create-order response received", {
            orderId,
            message: safeProviderMessage,
            data: redactProviderResponse(created.data, order.customer, "data") ?? "[missing]",
            resolvedData: redactProviderResponse(createdData, order.customer, "data") ?? "[missing]",
            providerOrderIdPresent: Boolean(shiprocketOrderId),
            shipmentIdPresent: Number.isSafeInteger(numericShipmentId) && numericShipmentId > 0,
          });
          if (!Number.isSafeInteger(numericShipmentId) || numericShipmentId < 1) {
            if (shiprocketOrderId) {
              bookingStep = "save_provider_order_id";
              const savedOrderId = await orders.updateOne(
                {
                  _id: order._id,
                  shiprocketBookingStartedAt: bookingStartedAt,
                  shiprocketShipmentId: { $exists: false },
                },
                { $set: { shiprocketOrderId, updatedAt: new Date() } },
              );
              if (savedOrderId.matchedCount !== 1) {
                throw new Error("Shiprocket created an order, but its ID could not be saved. Reconcile this order in Shiprocket before retrying.");
              }
            }
            const responseFields = Object.keys(createdData).slice(0, 12).join(", ") || "none";
            explicitPickupLocationRejection = !providerOrderIdReceived
              && /wrong pickup location entered|choose one location from the data given/i.test(
                `${providerMessage} ${nestedProviderMessage}`,
              );
            console.error("Shiprocket create order response did not include a shipment ID", {
              orderId,
              responseFields,
              providerOrderIdPresent: Boolean(shiprocketOrderId),
              shipmentIdPresent: false,
            });
            throw new Error(
              `Shiprocket did not return a valid shipment ID${shiprocketOrderId ? ` for order ${shiprocketOrderId}` : ""} (response fields: ${responseFields})${safeProviderMessage ? `; Shiprocket message: ${safeProviderMessage}` : ""}. The booking outcome is unconfirmed; reconcile this order in Shiprocket before retrying.`,
            );
          }
          bookingStep = "save_shipment_ids";
          const update = await orders.updateOne(
            {
              _id: order._id,
              paymentStatus: "paid",
              shiprocketBookingStartedAt: bookingStartedAt,
              shiprocketShipmentId: { $exists: false },
            },
            {
              $set: {
                shiprocketOrderId,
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
          order.shiprocketOrderId = shiprocketOrderId;
          order.shiprocketBookingStartedAt = undefined;
          console.info("Shiprocket order and shipment IDs saved", {
            orderId,
            shiprocketOrderId,
            shipmentId: String(numericShipmentId),
          });
        } catch (error) {
          if (
            (error instanceof ShiprocketRequestError && error.status >= 400 && error.status < 500)
            || (explicitPickupLocationRejection && !order.shiprocketOrderId)
          ) {
            const released = await orders.updateOne(
              { _id: order._id, shiprocketBookingStartedAt: bookingStartedAt },
              { $unset: { shiprocketBookingStartedAt: "" } },
            );
            if (released.matchedCount === 1 && explicitPickupLocationRejection) {
              console.warn("Released Shiprocket booking lock after an explicit pickup-location rejection", {
                orderId,
              });
            }
          }
          throw error;
        }
      }
    }

    let readyToShipEstimatedDelivery: string | undefined;
    if (!order.shiprocketPickupRequestedAt) {
      try {
        const rates = await getCourierRates(order.customer.pincode, order.shippingParcel, { orderId });
        readyToShipEstimatedDelivery = rates
          .find((rate) => rate.courierId === order.shippingCourierId)
          ?.estimatedDelivery.trim() || undefined;
        if (!readyToShipEstimatedDelivery) {
          console.warn("Shiprocket returned no ready-to-ship estimate for the selected courier", {
            orderId,
            courierId: order.shippingCourierId,
          });
        }
      } catch (error) {
        console.warn("Could not refresh the ready-to-ship delivery estimate", {
          orderId,
          courierId: order.shippingCourierId,
          errorType: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }

    if (!order.shiprocketAwb) {
      bookingStep = "assign_awb";
      console.info("Shiprocket courier assignment requested", {
        orderId,
        shipmentId: order.shiprocketShipmentId,
        courierId: order.shippingCourierId,
      });
      const assigned = await shiprocketRequest("/courier/assign/awb", {
        method: "POST",
        body: JSON.stringify({
          shipment_id: order.shiprocketShipmentId,
          courier_id: order.shippingCourierId,
        }),
      }, { orderId });
      const assignedData = responseData(assigned);
      if (typeof assignedData.awb_code !== "string" || !assignedData.awb_code.trim()) {
        throw new Error("Shiprocket accepted the courier assignment but has not returned an AWB yet. Contact Shiprocket support before retrying to avoid duplicate assignment.");
      }
      order.shiprocketAwb = assignedData.awb_code;
      if (typeof assignedData.courier_name === "string") order.shippingCourierName = assignedData.courier_name;
      console.info("Shiprocket courier assignment response accepted", {
        orderId,
        shipmentId: order.shiprocketShipmentId,
        courierId: order.shippingCourierId,
        courierName: order.shippingCourierName,
        awbPresent: true,
      });
      bookingStep = "save_awb";
      await orders.updateOne(
        { _id: order._id },
        { $set: { shiprocketAwb: order.shiprocketAwb, shippingCourierName: order.shippingCourierName, updatedAt: new Date() } },
      );
    }

    if (order.shiprocketAwb && readyToShipEstimatedDelivery) {
      const estimateSaved = await orders.updateOne(
        { _id: order._id, shiprocketAwb: order.shiprocketAwb },
        { $set: { shippingEstimatedDelivery: readyToShipEstimatedDelivery, updatedAt: new Date() } },
      );
      if (estimateSaved.matchedCount !== 1) {
        throw new Error("The shipment was booked, but its delivery estimate could not be saved.");
      }
      order.shippingEstimatedDelivery = readyToShipEstimatedDelivery;
    }

    if (!order.shiprocketPickupRequestedAt) {
      bookingStep = "request_pickup";
      const shipmentId = Number(order.shiprocketShipmentId);
      if (!Number.isSafeInteger(shipmentId) || shipmentId < 1) {
        throw new Error("The saved Shiprocket shipment ID is invalid.");
      }
      const pickup = await shiprocketRequest("/courier/generate/pickup", {
        method: "POST",
        body: JSON.stringify({ shipment_id: [shipmentId] }),
      }, { orderId });
      console.info("Shiprocket pickup response received", {
        orderId,
        shipmentId,
        pickupStatus: pickup.pickup_status,
        responseFields: Object.keys(pickup).slice(0, 12),
      });
      if (Number(pickup.pickup_status) !== 1) {
        throw new Error("The AWB is assigned, but Shiprocket did not confirm the pickup request. Retry booking to request pickup.");
      }
      const requestedAt = new Date();
      bookingStep = "save_pickup_request";
      await orders.updateOne(
        { _id: order._id },
        { $set: { shiprocketPickupRequestedAt: requestedAt, updatedAt: requestedAt } },
      );
      order.shiprocketPickupRequestedAt = requestedAt;
    }

    console.info("Shiprocket order booking completed", {
      orderId,
      shiprocketOrderId: order.shiprocketOrderId,
      shipmentId: order.shiprocketShipmentId,
      awbPresent: Boolean(order.shiprocketAwb),
      pickupRequested: true,
    });
    return NextResponse.json({
      ok: true,
      awb: order.shiprocketAwb,
      courier: order.shippingCourierName,
      pickupRequested: true,
    });
  } catch (error) {
    console.error("Shiprocket order booking failed", {
      orderId,
      step: bookingStep,
      errorType: error instanceof Error ? error.name : "UnknownError",
      ...(error instanceof Error
        ? {
            errorMessage: customerForLogs
              ? redactProviderResponse(error.message, customerForLogs, "message")
              : error.message.slice(0, 240),
          }
        : {}),
      ...(error instanceof ShiprocketRequestError
        ? {
            shiprocketStatus: error.status,
            responseFields: error.responseFields,
            errorFields: error.errorFields,
          }
        : {}),
    });
    return NextResponse.json(
      { message: error instanceof Error ? error.message : "Could not book this Shiprocket shipment." },
      { status: 502 },
    );
  }
}

import "server-only";

import type { CheckoutDetails, CustomOrder } from "@/types";
import { createGuestTrackingUrl } from "@/lib/guest-order-tracking";

type StoreOrderEmail = {
  id: string;
  userId?: string;
  customer: CheckoutDetails;
  items: { name: string; quantity: number; price: number }[];
  subtotal: number;
  shipping: number;
  total: number;
  paymentMethod?: "upi" | "card";
};

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not configured.`);
  return value;
}

async function sendEmail(
  recipient: string,
  subject: string,
  text: string,
  idempotencyKey: string,
): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requiredEnv("RESEND_API_KEY")}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      from: requiredEnv("RESEND_FROM_EMAIL"),
      to: [recipient],
      subject,
      text,
    }),
  });

  if (!response.ok) {
    throw new Error(`Resend email request failed with status ${response.status}.`);
  }
}

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
  }).format(amount);
}

function orderItemsText(items: StoreOrderEmail["items"]): string {
  return items
    .map((item) => `- ${item.name} x ${item.quantity}: ${formatPrice(item.price * item.quantity)}`)
    .join("\n");
}

export async function sendPaidStoreOrderEmails(order: StoreOrderEmail): Promise<void> {
  const ownerEmail = requiredEnv("ORDER_NOTIFICATION_EMAIL");
  const items = orderItemsText(order.items);
  const guestTrackingUrl = order.userId
    ? ""
    : createGuestTrackingUrl(order.id, order.customer.email);
  const address = [
    order.customer.address,
    order.customer.city,
    order.customer.state,
    order.customer.pincode,
  ].join(", ");

  await Promise.all([
    sendEmail(
      ownerEmail,
      `Paid order received: ${order.id}`,
      [
        `A new store order has been paid.`,
        `Order ID: ${order.id}`,
        `Customer: ${order.customer.name}`,
        `Email: ${order.customer.email}`,
        `Phone: ${order.customer.phone}`,
        `Address: ${address}`,
        "",
        "Items:",
        items,
        "",
        `Subtotal: ${formatPrice(order.subtotal)}`,
        `Shipping: ${formatPrice(order.shipping)}`,
        `Total: ${formatPrice(order.total)}`,
        `Payment method: ${order.paymentMethod || "Not recorded"}`,
      ].join("\n"),
      `store-paid-${order.id}-owner`,
    ),
    sendEmail(
      order.customer.email,
      `Your Gallery of Arts order is confirmed: ${order.id}`,
      [
        `Hi ${order.customer.name},`,
        "",
        "Thank you for your payment. Your Gallery of Arts order is confirmed.",
        `Order ID: ${order.id}`,
        "",
        "Items:",
        items,
        "",
        `Subtotal: ${formatPrice(order.subtotal)}`,
        `Shipping: ${formatPrice(order.shipping)}`,
        `Total: ${formatPrice(order.total)}`,
        "",
        ...(guestTrackingUrl
          ? [`Track your order securely: ${guestTrackingUrl}`]
          : ["We’ll be in touch if we need anything else."]),
      ].join("\n"),
      `store-paid-${order.id}-customer`,
    ),
  ]);
}

export async function sendCustomOrderEmails(
  id: string,
  order: CustomOrder,
): Promise<void> {
  const ownerEmail = requiredEnv("ORDER_NOTIFICATION_EMAIL");
  const summary = [
    `Request ID: ${id}`,
    `Customer: ${order.name}`,
    `Email: ${order.email}`,
    `Phone: ${order.phone}`,
    `Product type: ${order.productType}`,
    `Quantity: ${order.quantity}`,
    `Preferred colors: ${order.preferredColors || "Not specified"}`,
    `Budget: ${order.budget || "Not specified"}`,
    `Occasion: ${order.occasion || "Not specified"}`,
    `Required date: ${order.requiredDate || "Not specified"}`,
    `Details: ${order.details}`,
    ...(order.referenceImage ? [`Reference image: ${order.referenceImage}`] : []),
  ].join("\n");

  await Promise.all([
    sendEmail(
      ownerEmail,
      `New custom order request: ${id}`,
      `A new custom order request was submitted.\n\n${summary}`,
      `custom-order-${id}-owner`,
    ),
    sendEmail(
      order.email,
      `We received your custom order request: ${id}`,
      [
        `Hi ${order.name},`,
        "",
        "Thanks for sharing your custom order idea. We’ve received your request and will contact you soon.",
        "",
        summary,
      ].join("\n"),
      `custom-order-${id}-customer`,
    ),
  ]);
}

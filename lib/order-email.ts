import "server-only";

import nodemailer from "nodemailer";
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
  html?: string,
): Promise<void> {
  const user = requiredEnv("GMAIL_SMTP_USER");
  const password = requiredEnv("GMAIL_APP_PASSWORD").replace(/\s+/g, "");
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass: password },
  });
  const result = await transporter.sendMail({
    from: `Gallery of Arts <${user}>`,
    to: recipient,
    replyTo: user,
    subject,
    text,
    ...(html ? { html } : {}),
  });
  if (result.accepted.length === 0) {
    throw new Error(`Gmail SMTP did not accept the email for ${recipient}.`);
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

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function paidOrderHtml(order: StoreOrderEmail, items: string, trackingUrl: string): string {
  const trackingSection = trackingUrl
    ? `<p style="margin:28px 0">
        <a href="${escapeHtml(trackingUrl)}" style="display:inline-block;padding:13px 22px;background:#a14d68;color:#fff;text-decoration:none;border-radius:24px">View your order</a>
      </p>
      <p style="font-size:13px;color:#76666c">If the button doesn’t work, open this link:<br><a href="${escapeHtml(trackingUrl)}">${escapeHtml(trackingUrl)}</a></p>`
    : "";
  return `<!doctype html>
<html>
  <body style="margin:0;padding:32px 16px;background:#f8f4f0;font-family:Arial,sans-serif;color:#49333c">
    <div style="max-width:600px;margin:0 auto;padding:32px;background:#fff;border:1px solid #eadfe2;border-radius:16px">
      <p style="margin:0 0 20px;color:#a14d68;font-size:13px;letter-spacing:2px">GALLERY OF ARTS</p>
      <h1 style="margin:0 0 16px;font-size:26px">Your order is confirmed</h1>
      <p>Hi ${escapeHtml(order.customer.name)},</p>
      <p>Thank you for your payment. We’ve received your order.</p>
      <p><strong>Order reference:</strong> ${escapeHtml(order.id)}</p>
      <h2 style="margin:28px 0 12px;font-size:18px">Order summary</h2>
      <div style="padding:16px;background:#f8f4f0;border-radius:10px;white-space:pre-line">${escapeHtml(items)}</div>
      <p style="margin:20px 0 4px">Subtotal: ${escapeHtml(formatPrice(order.subtotal))}</p>
      <p style="margin:4px 0">Shipping: ${escapeHtml(formatPrice(order.shipping))}</p>
      <p style="margin:8px 0;font-size:18px"><strong>Total: ${escapeHtml(formatPrice(order.total))}</strong></p>
      <p style="margin:4px 0">Payment method: ${escapeHtml(order.paymentMethod || "Not recorded")}</p>
      ${trackingSection}
      <p style="margin-top:28px">Thank you for supporting handmade art!</p>
      <p>Gallery of Arts</p>
    </div>
  </body>
</html>`;
}

export async function sendPaidStoreOrderEmails(order: StoreOrderEmail): Promise<void> {
  const ownerEmail = requiredEnv("ORDER_NOTIFICATION_EMAIL");
  const items = orderItemsText(order.items);
  const guestTrackingUrl = order.userId
    ? ""
    : createGuestTrackingUrl(order.id, order.customer.email);
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  const accountTrackingUrl = siteUrl ? new URL("/account", siteUrl).toString() : "";
  const trackingUrl = guestTrackingUrl || accountTrackingUrl;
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
      paidOrderHtml(order, items, trackingUrl),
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
    ),
  ]);
}

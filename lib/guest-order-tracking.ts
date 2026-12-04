import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

function trackingSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_SECRET must be configured to secure guest order tracking.");
  }
  return secret;
}

export function createGuestTrackingToken(orderId: string, email: string) {
  return createHmac("sha256", trackingSecret())
    .update(`guest-order:${orderId}:${email.trim().toLowerCase()}`)
    .digest("base64url");
}

export function verifyGuestTrackingToken(orderId: string, email: string, token: unknown) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const expected = Buffer.from(createGuestTrackingToken(orderId, email));
  const supplied = Buffer.from(token);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function createGuestTrackingUrl(orderId: string, email: string) {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!siteUrl) throw new Error("NEXT_PUBLIC_SITE_URL must be configured to email guest tracking links.");
  const base = new URL(siteUrl);
  if (base.protocol !== "https:" && process.env.NODE_ENV === "production") {
    throw new Error("NEXT_PUBLIC_SITE_URL must use HTTPS in production.");
  }
  const trackingUrl = new URL("/order-tracking", base);
  trackingUrl.searchParams.set("id", orderId);
  trackingUrl.searchParams.set("token", createGuestTrackingToken(orderId, email));
  return trackingUrl.toString();
}

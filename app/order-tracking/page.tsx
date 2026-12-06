import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { verifyGuestTrackingToken } from "@/lib/guest-order-tracking";
import { formatPrice } from "@/lib/format";
import { ScrollReveal } from "@/components/motion/Reveal";
import type { CheckoutDetails } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

type GuestOrder = {
  _id: ObjectId;
  userId?: string;
  customer: CheckoutDetails;
  items: { name: string; quantity: number; price: number }[];
  total: number;
  status: string;
  paymentStatus?: string;
  shippingCourierName?: string;
  shippingEstimatedDelivery?: string;
  shiprocketAwb?: string;
  deliveryTrackingStatus?: string;
  updatedAt?: Date | string;
};

function formatUpdatedAt(value?: Date | string) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

export default async function GuestOrderTrackingPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; token?: string }>;
}) {
  const { id, token } = await searchParams;
  if (!id || !ObjectId.isValid(id)) notFound();

  const order = await (await getDb()).collection<GuestOrder>("orders").findOne({
    _id: new ObjectId(id),
    userId: { $exists: false },
  });
  if (!order || !verifyGuestTrackingToken(id, order.customer.email, token)) notFound();

  return (
    <main className="min-h-screen bg-gallery-paper px-4 py-12 text-ink">
      <ScrollReveal className="mx-auto w-full max-w-2xl">
        <section className="rounded-card border border-gallery-border bg-white p-6 shadow-card sm:p-9">
          <p className="editorial-eyebrow">Guest order tracking</p>
          <h1 className="mt-3 font-display text-3xl font-medium sm:text-4xl">Your order</h1>
          <p className="mt-3 text-sm text-muted">
            Order reference: <span className="break-all font-mono">{id}</span>
          </p>

          <div className="mt-6 rounded-xl bg-soft-cream p-4">
            <p className="text-sm text-muted">Order status</p>
            <p className="mt-1 text-lg font-semibold capitalize text-ink">{order.status.replace(/-/g, " ")}</p>
            <p className="mt-2 text-sm text-muted">
              Payment: {order.paymentStatus === "paid" ? "Paid" : order.paymentStatus || "Pending"}
            </p>
          </div>

          {(order.shippingCourierName || order.shiprocketAwb || order.deliveryTrackingStatus) && (
            <div className="mt-5 border-t border-gallery-border pt-5">
              <h2 className="font-semibold">Delivery updates</h2>
              {order.deliveryTrackingStatus && <p className="mt-2 text-sm font-medium text-primary">{order.deliveryTrackingStatus}</p>}
              <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
                {order.shippingCourierName && <div><dt className="text-muted">Courier</dt><dd className="mt-1">{order.shippingCourierName}</dd></div>}
                {order.shiprocketAwb && <div><dt className="text-muted">Tracking number (AWB)</dt><dd className="mt-1 break-all font-semibold">{order.shiprocketAwb}</dd></div>}
                {order.shiprocketAwb && order.shippingEstimatedDelivery && <div><dt className="text-muted">Estimated delivery</dt><dd className="mt-1">{order.shippingEstimatedDelivery}</dd></div>}
              </dl>
            </div>
          )}

          <div className="mt-5 border-t border-gallery-border pt-5">
            <h2 className="font-semibold">Items</h2>
            <ul className="mt-3 space-y-2 text-sm">
              {order.items.map((item, index) => (
                <li key={`${item.name}-${index}`} className="flex justify-between gap-4">
                  <span>{item.name} × {item.quantity}</span>
                  <span className="shrink-0">{formatPrice(item.price * item.quantity)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-4 border-t border-gallery-border pt-4 text-right text-lg font-semibold">
              Total: {formatPrice(order.total)}
            </p>
          </div>

          {formatUpdatedAt(order.updatedAt) && (
            <p className="mt-4 text-xs text-muted">Last updated {formatUpdatedAt(order.updatedAt)}. Reopen this link to see new updates.</p>
          )}
          <Link href="/shop" className="mt-7 inline-flex min-h-11 items-center rounded-full bg-primary px-6 py-3 text-sm font-medium text-white transition hover:bg-primary-dark">
            Continue shopping
          </Link>
        </section>
      </ScrollReveal>
    </main>
  );
}

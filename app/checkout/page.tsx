
"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Script from "next/script";
import { useCart } from "@/context/CartProvider";
import { formatPrice } from "@/lib/format";
import { submitOrder, verifyUpiPayment } from "@/lib/api";
import type { CheckoutDetails } from "@/types";
import { ScrollReveal } from "@/components/motion/Reveal";

type RazorpaySuccess = {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
};

type RazorpayOptions = {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  config: {
    display: {
      blocks: {
        preferred: {
          name: string;
          instruments: { method: "upi" | "card" }[];
        };
      };
      sequence: string[];
      preferences: { show_default_blocks: boolean };
    };
  };
  handler: (response: RazorpaySuccess) => void;
  modal: { ondismiss: () => void };
  prefill: { name: string; email: string; contact: string };
};

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => {
      open: () => void;
      on: (event: "payment.failed", handler: (response: { error?: { description?: string } }) => void) => void;
    };
  }
}

const initialDetails: CheckoutDetails = {
  name: "",
  phone: "",
  email: "",
  address: "",
  city: "",
  state: "",
  pincode: "",
  notes: "",
};
const CHECKOUT_KEY_STORAGE = "gallery-checkout-idempotency";
type AccountCheck = "loading" | "signed-in" | "signed-out" | "error";

export default function CheckoutPage() {
  const router = useRouter();
  const { items, lines, subtotal, shipping, total, clear, productsLoading, productsError, refreshProducts, shippingSettings, shippingSettingsLoading, shippingSettingsError: shippingLoadError, refreshShippingSettings } = useCart();
  const [customer, setCustomer] =
    useState<CheckoutDetails>(initialDetails);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [paymentScriptReady, setPaymentScriptReady] = useState(false);
  const [paymentScriptFailed, setPaymentScriptFailed] = useState(false);
  const [accountCheck, setAccountCheck] = useState<AccountCheck>("loading");
  const idempotencyKey = useRef<string | null>(null);
  const paymentVerificationStarted = useRef(false);

  useEffect(() => {
    let active = true;
    void fetch("/api/auth/session", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not verify your account.");
        return response.json() as Promise<{ name?: unknown; email?: unknown }>;
      })
      .then((session) => {
        if (!active) return;
        const email = session.email;
        if (typeof email !== "string" || !email) {
          setAccountCheck("signed-out");
          return;
        }
        setCustomer((current) => ({
          ...current,
          name: current.name || (typeof session.name === "string" ? session.name : ""),
          email,
        }));
        setAccountCheck("signed-in");
      })
      .catch((cause) => {
        if (!active) return;
        console.error("Could not verify the checkout account:", cause);
        setAccountCheck("error");
      });

    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (paymentScriptReady || paymentScriptFailed) return;
    if (window.Razorpay) {
      setPaymentScriptReady(true);
      return;
    }

    const timeout = window.setTimeout(() => {
      if (!window.Razorpay) {
        setPaymentScriptFailed(true);
        setError("Razorpay checkout did not load. Check your connection or browser blockers, then refresh this page.");
      }
    }, 15000);
    return () => window.clearTimeout(timeout);
  }, [paymentScriptFailed, paymentScriptReady]);

  function clearCheckoutKey() {
    idempotencyKey.current = null;
    try {
      sessionStorage.removeItem(CHECKOUT_KEY_STORAGE);
    } catch {
      // The completed order remains idempotent if browser storage is unavailable.
    }
  }

  function updateField(
    field: keyof CheckoutDetails,
    value: string
  ) {
    setCustomer((previous) => ({
      ...previous,
      [field]: value,
    }));
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    setError("");

    if (accountCheck !== "signed-in") {
      setError(accountCheck === "loading"
        ? "Checking your account. Please wait a moment."
        : "Please sign in before continuing to payment.");
      return;
    }

    if (items.length === 0) {
      setError("Your cart is empty. Please add a product first.");
      return;
    }

    if (productsLoading || productsError || lines.length !== items.length) {
      setError(productsError || (productsLoading
        ? "Product availability is still being checked. Please wait and try again."
        : "One or more products are unavailable. Return to your cart and remove them before checkout."));
      return;
    }

    if (shippingSettingsLoading || shippingLoadError || shipping === null || total === null) {
      setError("Current shipping charges could not be loaded. Retry loading them before placing your order.");
      return;
    }

    setLoading(true);

    try {
      let checkoutKey = idempotencyKey.current;
      if (!checkoutKey) {
        try {
          checkoutKey = sessionStorage.getItem(CHECKOUT_KEY_STORAGE);
        } catch {
          // The in-memory key still prevents duplicate submits in this page session.
        }
        checkoutKey ||= crypto.randomUUID();
        idempotencyKey.current = checkoutKey;
        try {
          sessionStorage.setItem(CHECKOUT_KEY_STORAGE, checkoutKey);
        } catch {
          // Continue with the in-memory key when browser storage is unavailable.
        }
      }

      const result = await submitOrder({
        customer,
        items: items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
        })),
        idempotencyKey: checkoutKey,
      });

      if (!result.ok || !result.id) {
        throw new Error("We could not create your order.");
      }

      if (result.paid) {
        clearCheckoutKey();
        clear();
        router.push(`/order-success?id=${encodeURIComponent(result.id)}`);
        return;
      }
      if (!result.payment) throw new Error("The payment session could not be prepared. Please try again.");
      if (!window.Razorpay) throw new Error("The secure UPI checkout has not loaded. Refresh the page and try again.");

      paymentVerificationStarted.current = false;
      const checkout = new window.Razorpay({
        key: result.payment.keyId,
        order_id: result.payment.orderId,
        amount: result.payment.amount,
        currency: result.payment.currency,
        name: "Gallery of Arts",
        description: "Payment for your order",
        config: {
          display: {
            blocks: {
              preferred: {
                name: "UPI or Card",
                instruments: [{ method: "upi" }, { method: "card" }],
              },
            },
            sequence: ["block.preferred"],
            preferences: { show_default_blocks: false },
          },
        },
        prefill: { name: customer.name, email: customer.email, contact: customer.phone },
        handler: async (payment) => {
          paymentVerificationStarted.current = true;
          try {
            await verifyUpiPayment({
              orderId: result.id,
              razorpayPaymentId: payment.razorpay_payment_id,
              razorpaySignature: payment.razorpay_signature,
            });
            clearCheckoutKey();
            clear();
            router.push(`/order-success?id=${encodeURIComponent(result.id)}`);
          } catch (verificationError) {
            setError(verificationError instanceof Error ? verificationError.message : "We could not verify your payment.");
          } finally {
            setLoading(false);
          }
        },
        modal: {
          ondismiss: () => {
            if (!paymentVerificationStarted.current) {
              setError("Payment was cancelled. Your order is still awaiting payment; you can safely try again.");
              setLoading(false);
            }
          },
        },
      });
      checkout.on("payment.failed", (failure) => {
        setError(failure.error?.description || "UPI payment failed. Please try again.");
        setLoading(false);
      });
      checkout.open();
    } catch (err) {
      if (err instanceof Error && /reservation expired/i.test(err.message)) {
        clearCheckoutKey();
      }
      setError(
        err instanceof Error
          ? err.message
          : "Something went wrong. Please try again."
      );
      setLoading(false);
    }
  }

  if (items.length === 0) {
    return (
      <main className="min-h-screen bg-gallery-paper px-6 py-20 text-ink">
        <ScrollReveal className="mx-auto max-w-xl">
        <div className="rounded-card border border-gallery-border bg-white p-10 text-center shadow-card">
          <h1 className="font-display text-3xl font-medium">
            Your cart is empty
          </h1>
          <p className="mt-3 text-muted">
            Add your favourite handmade crafts before checkout.
          </p>
          <Link
            href="/shop"
            className="mt-6 inline-flex min-h-11 items-center rounded-full bg-primary px-7 py-3 font-medium text-white transition hover:bg-primary-dark"
          >
            Explore the Shop
          </Link>
        </div>
        </ScrollReveal>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-gallery-paper text-ink">
      <Script
        src="https://checkout.razorpay.com/v1/checkout.js"
        strategy="afterInteractive"
        onLoad={() => {
          setPaymentScriptReady(true);
          setPaymentScriptFailed(false);
          setError("");
        }}
        onError={() => {
          setPaymentScriptFailed(true);
          setError("Razorpay checkout could not load. Check your connection or browser blockers, then refresh this page.");
        }}
      />
      <section className="page-container section-space">
        <ScrollReveal>
        <p className="editorial-eyebrow">
          Gallery of Arts
        </p>
        <h1 className="mt-3 font-display text-4xl font-medium tracking-tight md:text-5xl">
          Checkout
        </h1>
        <p className="mt-3 text-muted">
          Almost there! Add your delivery details below.
        </p>
        </ScrollReveal>

        {accountCheck === "signed-out" && (
          <p role="status" className="mt-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            Sign in with your Gallery of Arts account to continue.{" "}
            <Link href="/login?redirect=%2Fcheckout" className="font-semibold underline">Sign in</Link>
          </p>
        )}
        {accountCheck === "error" && (
          <p role="alert" className="mt-6 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
            We couldn’t verify your account. Refresh the page or{" "}
            <Link href="/login?redirect=%2Fcheckout" className="font-semibold underline">sign in again</Link>.
          </p>
        )}

        <ScrollReveal delay={0.08}>
        <form
          onSubmit={handleSubmit}
          className="mt-10 grid gap-8 lg:grid-cols-3"
        >
          <div className="space-y-7 lg:col-span-2">
            <section className="rounded-card border border-gallery-border bg-white p-6 shadow-card md:p-8">
              <h2 className="font-display text-2xl font-medium text-ink">
                Delivery Details
              </h2>
              <p className="mt-2 text-sm text-muted">
                Add the address where you’d like your order delivered.
              </p>

              <div className="mt-6 grid gap-5 sm:grid-cols-2">
                {(
                  [
                    ["name", "Full name", "Name for the delivery label"],
                    ["phone", "Phone number", "e.g. 98765 43210"],
                    ["email", "Account email", ""],
                    ["address", "House / street address", "Flat, building, street, and area"],
                    ["city", "City", "Your city or town"],
                    ["state", "State", "Your state"],
                    ["pincode", "PIN code", "6-digit postal PIN"],
                  ] as [keyof CheckoutDetails, string, string][]
                ).map(([field, label, placeholder]) => (
                  <label
                    key={field}
                    className={
                      field === "address" || field === "email"
                        ? "sm:col-span-2"
                        : "block"
                    }
                  >
                    <span className="mb-2 block text-sm font-medium text-ink">
                      {label}
                    </span>
                    <input
                      required
                      type={field === "email" ? "email" : field === "phone" ? "tel" : "text"}
                      autoComplete={
                        field === "name"
                          ? "shipping name"
                          : field === "phone"
                            ? "shipping tel"
                            : field === "email"
                              ? "email"
                              : field === "address"
                                ? "shipping address-line1"
                                : field === "city"
                                  ? "shipping address-level2"
                                  : field === "state"
                                    ? "shipping address-level1"
                                    : "shipping postal-code"
                      }
                      inputMode={field === "phone" ? "tel" : field === "pincode" ? "numeric" : undefined}
                      pattern={field === "pincode" ? "[0-9]{6}" : undefined}
                      title={field === "pincode" ? "Enter a 6-digit PIN code." : undefined}
                      minLength={field === "name" ? 2 : undefined}
                      maxLength={
                        field === "name" ? 100
                          : field === "phone" ? 30
                            : field === "email" ? 254
                              : field === "address" ? 300
                                : field === "pincode" ? 6
                                  : 100
                      }
                      readOnly={field === "email"}
                      value={customer[field] ?? ""}
                      onChange={(event) =>
                        updateField(field, event.target.value)
                      }
                      placeholder={placeholder}
                      className="w-full rounded-xl border border-gallery-border bg-soft-cream px-4 py-3 text-ink outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/10 read-only:bg-gray-100 read-only:text-muted"
                    />
                    {field === "email" && (
                      <span className="mt-2 block text-xs text-muted">
                        Order updates will be sent to this signed-in account email.
                      </span>
                    )}
                    {field === "address" && (
                      <span className="mt-2 block text-xs text-muted">
                        Include the flat or house number and your area for easier delivery.
                      </span>
                    )}
                  </label>
                ))}

                <label className="sm:col-span-2">
                  <span className="mb-2 block text-sm font-medium text-[#49333C]">
                    Order notes (optional)
                  </span>
                  <textarea
                    rows={3}
                    maxLength={1000}
                    value={customer.notes ?? ""}
                    onChange={(event) =>
                      updateField("notes", event.target.value)
                    }
                    placeholder="Optional: landmark, best time to call, or other delivery instructions"
                    className="w-full rounded-xl border border-gallery-border bg-soft-cream px-4 py-3 text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                  />
                </label>
              </div>
            </section>
            <section className="rounded-card border border-gallery-border bg-white p-6 shadow-card md:p-8">
              <h2 className="font-display text-2xl font-medium text-ink">Payment Methods</h2>
              <div className="mt-5 rounded-xl border border-primary/30 bg-soft-cream p-4">
                <p className="font-medium text-ink">UPI or Card via Razorpay</p>
                <p className="mt-1 text-sm leading-6 text-muted">
                  After you continue, choose UPI or card in Razorpay’s secure checkout. Your items are reserved for 24 hours while you complete payment.
                </p>
              </div>
            </section>
          </div>

          <aside className="h-fit rounded-card border border-gallery-border bg-white p-6 shadow-card md:p-8 lg:sticky lg:top-24">
            <h2 className="font-display text-2xl font-medium text-ink">
              Your Order
            </h2>

            <div className="mt-6 space-y-4">
              {productsError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">Could not verify your products. {productsError} <button type="button" onClick={() => void refreshProducts()} className="ml-1 font-semibold underline">Retry</button></p>}
              {lines.map(({ item, product }) => (
                <div
                  key={item.productId}
                  className="flex justify-between gap-4 text-sm"
                >
                  <span className="min-w-0 break-words text-muted">
                    {product.name} × {item.quantity}
                  </span>
                  <span className="shrink-0 font-medium text-ink">
                    {formatPrice(product.price * item.quantity)}
                  </span>
                </div>
              ))}

              <div className="flex justify-between border-t pt-4">
                <span>Subtotal</span>
                <span>{formatPrice(subtotal)}</span>
              </div>

              <div className="flex justify-between">
                <span>Shipping</span>
                <span>{shippingSettingsLoading ? "Loading…" : shipping === null ? "Unavailable" : shipping > 0 ? formatPrice(shipping) : "Free"}</span>
              </div>
              {shippingSettings?.freeShippingEnabled && <p className="text-right text-xs text-gray-500">Free shipping on orders of {formatPrice(shippingSettings.freeShippingThreshold)} or more.</p>}
              {shippingLoadError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">{shippingLoadError} <button type="button" onClick={() => void refreshShippingSettings()} className="font-semibold underline">Retry</button></p>}

              <div className="flex justify-between border-t border-gallery-border pt-4 text-lg font-semibold text-ink">
                <span>Total</span>
                <span>{total === null ? "—" : formatPrice(total)}</span>
              </div>
            </div>

            {error && (
              <p
                role="alert"
                className="mt-5 rounded-xl bg-rose-50 p-3 text-sm text-rose-700"
              >
                {error}
                {error.toLowerCase().includes("sign in") && (
                  <Link
                    href="/login?redirect=%2Fcheckout"
                    className="ml-1 font-semibold underline"
                  >
                    Sign in
                  </Link>
                )}
              </p>
            )}

            <button
              type="submit"
              aria-busy={loading}
              disabled={loading || accountCheck !== "signed-in" || !paymentScriptReady || productsLoading || !!productsError || lines.length !== items.length || shippingSettingsLoading || !!shippingLoadError || shipping === null}
              className="mt-7 w-full rounded-full bg-primary py-4 font-medium text-white transition hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading ? "Opening secure checkout..." : accountCheck === "loading" ? "Checking your account..." : accountCheck !== "signed-in" ? "Sign in to continue" : paymentScriptReady ? `Pay securely · ${total === null ? "" : formatPrice(total)}` : paymentScriptFailed ? "Checkout unavailable — refresh page" : "Loading secure checkout..."}
            </button>

            <p className="mt-5 text-xs leading-5 text-gray-500">
              Your order is confirmed only after the payment is verified by Razorpay.
            </p>
          </aside>
        </form>
        </ScrollReveal>
      </section>
    </main>
  );
}

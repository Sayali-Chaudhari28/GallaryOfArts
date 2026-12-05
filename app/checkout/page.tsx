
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

type LiveRate = {
  courierId: number;
  courierName: string;
  amount: number;
  estimatedDelivery: string;
  quote: string;
};

type PincodeValidation = "idle" | "checking" | "valid" | "invalid" | "error";
type ShippingRateMode = "initializing" | "waiting" | "legacy" | "loading" | "live" | "error";
type ShiprocketMode = "loading" | "enabled" | "disabled" | "error" | "auth-error";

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

async function hashCheckoutContext(context: {
  customer: CheckoutDetails;
  items: Array<{ productId: string; quantity: number }>;
  shipping: { mode: "live"; pincode: string; courierId: number; courierName: string; amount: number; estimatedDelivery: string }
    | { mode: "legacy"; amount: number | null };
}) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(context)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default function CheckoutPage() {
  const router = useRouter();
  const { items, lines, subtotal, shipping, total, clear, productsLoading, productsError, refreshProducts, shippingSettings, shippingSettingsLoading, shippingSettingsError: shippingLoadError, refreshShippingSettings } = useCart();
  const [customer, setCustomer] =
    useState<CheckoutDetails>(initialDetails);
  const [checkoutSessionStatus, setCheckoutSessionStatus] =
    useState<"loading" | "guest" | "authenticated">("loading");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [paymentScriptReady, setPaymentScriptReady] = useState(false);
  const [paymentScriptFailed, setPaymentScriptFailed] = useState(false);
  const [shippingRateMode, setShippingRateMode] = useState<ShippingRateMode>("initializing");
  const [shiprocketMode, setShiprocketMode] = useState<ShiprocketMode>("loading");
  const [shippingRates, setShippingRates] = useState<LiveRate[]>([]);
  const [selectedShippingQuote, setSelectedShippingQuote] = useState("");
  const [shippingRateRetryable, setShippingRateRetryable] = useState(true);
  const [shippingConfigRetry, setShippingConfigRetry] = useState(0);
  const [pincodeValidation, setPincodeValidation] = useState<PincodeValidation>("idle");
  const idempotencyKey = useRef<string | null>(null);
  const idempotencyFingerprint = useRef<string | null>(null);
  const paymentVerificationStarted = useRef(false);
  const shippingItemsKey = items.map((item) => `${item.productId}:${item.quantity}`).sort().join("|");
  const selectedShippingRate = shippingRates.find((rate) => rate.quote === selectedShippingQuote);
  const payableTotal = shippingRateMode === "live"
    ? selectedShippingRate ? subtotal + selectedShippingRate.amount : null
    : shippingRateMode === "legacy" ? total : null;

  useEffect(() => {
    let active = true;
    void fetch("/api/auth/session", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not verify your account.");
        return response.json() as Promise<{ userId?: unknown; name?: unknown; email?: unknown }>;
      })
      .then((session) => {
        if (!active) return;
        const authenticated = typeof session.userId === "string" && session.userId.length > 0;
        setCheckoutSessionStatus(authenticated ? "authenticated" : "guest");
        if (!authenticated) return;
        const email = session.email;
        if (typeof email !== "string" || !email) return;
        setCustomer((current) => ({
          ...current,
          name: current.name || (typeof session.name === "string" ? session.name : ""),
          email: current.email || email,
        }));
      })
      .catch((cause) => {
        if (!active) return;
        console.error("Could not verify the checkout account:", cause);
      });

    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!/^\d{6}$/.test(customer.pincode)) {
      setPincodeValidation("idle");
      return;
    }

    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setPincodeValidation("checking");
      void fetch(`/api/pincode/validate?pincode=${encodeURIComponent(customer.pincode)}`, {
        signal: controller.signal,
      })
        .then(async (response) => {
          const data = await response.json() as { valid?: unknown; message?: unknown };
          if (!response.ok) {
            throw new Error(typeof data.message === "string" ? data.message : "Could not verify this PIN code.");
          }
          if (typeof data.valid !== "boolean") throw new Error("Could not verify this PIN code.");
          return data.valid;
        })
        .then((valid) => {
          if (active) setPincodeValidation(valid ? "valid" : "invalid");
        })
        .catch((cause) => {
          if (!active || controller.signal.aborted) return;
          console.error("Could not validate checkout PIN code:", cause);
          setPincodeValidation("error");
        });
    }, 300);

    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [customer.pincode]);

  useEffect(() => {
    let active = true;
    setShiprocketMode("loading");
    void fetch("/api/shipping-rates", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load delivery settings.");
        return response.json() as Promise<{ enabled?: unknown }>;
      })
      .then((data) => {
        if (!active) return;
        if (typeof data.enabled !== "boolean") throw new Error("Invalid delivery settings response.");
        setShiprocketMode(data.enabled ? "enabled" : "disabled");
      })
      .catch((cause) => {
        if (!active) return;
        console.error("Could not load delivery settings:", cause);
        setShiprocketMode("error");
      });

    return () => { active = false; };
  }, [shippingConfigRetry]);

  useEffect(() => {
    if (shiprocketMode === "loading") {
      setShippingRateMode("initializing");
    } else if (shiprocketMode === "error" || shiprocketMode === "auth-error") {
      setShippingRateMode("error");
      setShippingRateRetryable(shiprocketMode === "error");
    } else if (shiprocketMode === "disabled") {
      setShippingRateMode("legacy");
    } else {
      setShippingRateMode("waiting");
    }

    setShippingRates([]);
    setSelectedShippingQuote("");
  }, [customer.pincode, customer.email, shippingItemsKey, shiprocketMode]);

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
    idempotencyFingerprint.current = null;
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
    if (field === "pincode") {
      setPincodeValidation("idle");
      setError("");
      setShippingRateMode(
        shiprocketMode === "enabled"
          ? "waiting"
          : shiprocketMode === "disabled" ? "legacy" : "initializing",
      );
      setShippingRates([]);
      setSelectedShippingQuote("");
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    setError("");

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

    if (!/^\d{6}$/.test(customer.pincode)) {
      setError("Enter a valid 6-digit delivery PIN code.");
      return;
    }
    if (pincodeValidation === "checking") {
      setError("PIN code verification is still in progress. Please wait a moment.");
      return;
    }
    if (pincodeValidation === "invalid") {
      setError("This PIN code was not found. Check it and try again.");
      return;
    }

    if (shippingRateMode === "initializing" || shippingRateMode === "waiting" || shippingRateMode === "loading") {
      if (shippingRateMode !== "waiting" || shiprocketMode !== "enabled") {
        setError("Delivery calculation is not ready yet. Please try again in a moment.");
        return;
      }

      setLoading(true);
      setShippingRateMode("loading");
      setShippingRateRetryable(true);
      try {
        const response = await fetch("/api/shipping-rates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pincode: customer.pincode,
            email: customer.email,
            items: items.map(({ productId, quantity }) => ({ productId, quantity })),
          }),
          cache: "no-store",
        });
        const data = await response.json() as {
          enabled?: unknown;
          rates?: LiveRate[];
          message?: string;
          retryable?: unknown;
        };
        if (!response.ok) {
          if (data.retryable === false) {
            setShippingRateRetryable(false);
            setShiprocketMode("auth-error");
          }
          throw new Error(typeof data.message === "string" ? data.message : "Could not load live delivery rates.");
        }
        if (data.enabled !== true) {
          setShiprocketMode("disabled");
          setShippingRateMode("legacy");
          return;
        }
        if (!Array.isArray(data.rates) || data.rates.length === 0) {
          throw new Error("No live delivery rates were returned.");
        }
        setShippingRates(data.rates);
        setSelectedShippingQuote(data.rates[0].quote);
        setShippingRateMode("live");
      } catch (cause) {
        console.error("Could not load live delivery rates:", cause);
        setShippingRateMode("error");
        setShippingRates([]);
        setSelectedShippingQuote("");
      } finally {
        setLoading(false);
      }
      return;
    }
    if (shippingRateMode === "error") {
      setError("Delivery rates are temporarily unavailable. Please retry.");
      return;
    }
    if (shippingRateMode === "live" && !shippingRates.some((rate) => rate.quote === selectedShippingQuote)) {
      setError("Choose an available courier before placing your order.");
      return;
    }
    if (shippingRateMode === "legacy" && (shippingSettingsLoading || shippingLoadError || shipping === null || total === null)) {
      setError("Current shipping charges could not be loaded. Retry loading them before placing your order.");
      return;
    }

    setLoading(true);

    try {
      const checkoutFingerprint = await hashCheckoutContext({
        customer: {
          name: customer.name.trim(),
          phone: customer.phone.trim(),
          email: customer.email.trim().toLowerCase(),
          address: customer.address.trim(),
          city: customer.city.trim(),
          state: customer.state.trim(),
          pincode: customer.pincode.trim(),
          notes: customer.notes.trim(),
        },
        items: items.map(({ productId, quantity }) => ({ productId, quantity }))
          .sort((first, second) => first.productId.localeCompare(second.productId)),
        shipping: shippingRateMode === "live" && selectedShippingRate
          ? {
            mode: "live",
            pincode: customer.pincode,
            courierId: selectedShippingRate.courierId,
            courierName: selectedShippingRate.courierName,
            amount: selectedShippingRate.amount,
            estimatedDelivery: selectedShippingRate.estimatedDelivery,
          }
          : { mode: "legacy", amount: shipping },
      });
      let checkoutKey = idempotencyFingerprint.current === checkoutFingerprint
        ? idempotencyKey.current
        : null;
      if (!checkoutKey) {
        try {
          const stored = sessionStorage.getItem(CHECKOUT_KEY_STORAGE);
          if (stored) {
            const parsed: unknown = JSON.parse(stored);
            if (
              parsed &&
              typeof parsed === "object" &&
              "key" in parsed &&
              typeof parsed.key === "string" &&
              /^[a-f0-9-]{36}$/i.test(parsed.key) &&
              "fingerprint" in parsed &&
              parsed.fingerprint === checkoutFingerprint
            ) {
              checkoutKey = parsed.key;
            }
          }
        } catch {
          // A fresh in-memory key is used when browser storage is unavailable or outdated.
        }
        checkoutKey ||= crypto.randomUUID();
        idempotencyKey.current = checkoutKey;
        idempotencyFingerprint.current = checkoutFingerprint;
        try {
          sessionStorage.setItem(CHECKOUT_KEY_STORAGE, JSON.stringify({
            key: checkoutKey,
            fingerprint: checkoutFingerprint,
          }));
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
        ...(shippingRateMode === "live" ? { shippingQuote: selectedShippingQuote } : {}),
      });

      if (!result.ok || !result.id) {
        throw new Error("We could not create your order.");
      }

      if (result.paid) {
        clearCheckoutKey();
        clear();
        router.push(result.guestTrackingToken
          ? `/order-tracking?id=${encodeURIComponent(result.id)}&token=${encodeURIComponent(result.guestTrackingToken)}`
          : `/order-success?id=${encodeURIComponent(result.id)}`);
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
              ...(result.guestTrackingToken ? { guestTrackingToken: result.guestTrackingToken } : {}),
            });
            clearCheckoutKey();
            clear();
            router.push(result.guestTrackingToken
              ? `/order-tracking?id=${encodeURIComponent(result.id)}&token=${encodeURIComponent(result.guestTrackingToken)}`
              : `/order-success?id=${encodeURIComponent(result.id)}`);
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
      if (err instanceof Error && /reservation expired|cart or delivery details changed/i.test(err.message)) {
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

        {checkoutSessionStatus === "guest" && (
          <p className="mt-6 rounded-xl border border-gallery-border bg-white p-4 text-sm text-muted">
            You can check out as a guest.{" "}
            <Link href="/login?redirect=%2Fcheckout" className="font-semibold text-primary underline">Sign in</Link>
            {" "}if you want your order saved to your account. Guest orders receive a secure tracking link by email.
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
                    ["email", "Email address", ""],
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
                      value={customer[field] ?? ""}
                      onChange={(event) =>
                        updateField(field, event.target.value)
                      }
                      placeholder={placeholder}
                      className="w-full rounded-xl border border-gallery-border bg-soft-cream px-4 py-3 text-ink outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/10"
                    />
                    {field === "email" && (
                      <span className="mt-2 block text-xs text-muted">
                        Order confirmations and updates will be sent to this email.
                      </span>
                    )}
                    {field === "address" && (
                      <span className="mt-2 block text-xs text-muted">
                        Include the flat or house number and your area for easier delivery.
                      </span>
                    )}
                    {field === "pincode" && pincodeValidation !== "idle" && (
                      <span
                        aria-live="polite"
                        className={`mt-2 block text-xs ${
                          pincodeValidation === "invalid" || pincodeValidation === "error"
                            ? "text-red-700"
                            : pincodeValidation === "valid"
                              ? "text-green-700"
                              : "text-muted"
                        }`}
                      >
                        {pincodeValidation === "checking" && "Checking PIN code…"}
                        {pincodeValidation === "valid" && "PIN code verified."}
                        {pincodeValidation === "invalid" && "This PIN code was not found. Check the number."}
                        {pincodeValidation === "error" && "Could not verify right now. Checkout will retry."}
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

              {shippingRateMode === "live" && (
                <div className="space-y-2 border-t border-gallery-border pt-4">
                  <p className="block text-sm font-medium">Lowest-cost delivery</p>
                  <p className="text-xs text-muted">
                    We selected the lowest available delivery charge.
                  </p>
                  {selectedShippingRate && (
                    <p className="rounded-xl border border-gallery-border bg-soft-cream px-3 py-3 text-sm text-ink">
                      {selectedShippingRate.courierName} · {formatPrice(selectedShippingRate.amount)}
                      {selectedShippingRate.estimatedDelivery ? ` · ${selectedShippingRate.estimatedDelivery}` : ""}
                    </p>
                  )}
                </div>
              )}
              {shippingRateMode === "error" && (
                <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">
                  {shippingRateRetryable
                    ? <>Delivery rate unavailable. Please try again.{" "}
                      <button
                        type="button"
                        onClick={() => {
                          if (shiprocketMode === "error") {
                            setShippingConfigRetry((current) => current + 1);
                          } else {
                            setShippingRateMode("waiting");
                            setError("");
                          }
                        }}
                        className="font-semibold underline"
                      >
                        Retry
                      </button>
                    </>
                    : "Delivery rates are temporarily unavailable. Please contact the shop for help."}
                </p>
              )}
              {shippingRateMode === "legacy" && shippingSettings?.freeShippingEnabled && <p className="text-right text-xs text-gray-500">Free shipping on orders of {formatPrice(shippingSettings.freeShippingThreshold)} or more.</p>}
              {shippingRateMode === "legacy" && shippingLoadError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">Shipping is temporarily unavailable. <button type="button" onClick={() => void refreshShippingSettings()} className="font-semibold underline">Retry</button></p>}

              <div className="flex justify-between border-t border-gallery-border pt-4 text-lg font-semibold text-ink">
                <span>Total</span>
                <span>{payableTotal === null ? "—" : formatPrice(payableTotal)}</span>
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
              disabled={loading || !paymentScriptReady || productsLoading || !!productsError || lines.length !== items.length || shippingRateMode === "initializing" || shippingRateMode === "loading" || shippingRateMode === "error" || (shippingRateMode === "live" ? !selectedShippingQuote : shippingRateMode === "legacy" && (shippingSettingsLoading || !!shippingLoadError || shipping === null))}
              className="mt-7 w-full rounded-full bg-primary py-4 font-medium text-white transition hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading
                ? shippingRateMode === "loading" ? "Checking delivery..." : "Opening secure checkout..."
                : !paymentScriptReady
                  ? paymentScriptFailed ? "Checkout unavailable — refresh page" : "Loading secure checkout..."
                  : shiprocketMode === "enabled" && shippingRateMode === "waiting"
                    ? "Checkout"
                    : shippingRateMode === "live"
                      ? `Continue to payment · ${payableTotal === null ? "" : formatPrice(payableTotal)}`
                      : `Pay securely${payableTotal === null ? "" : ` · ${formatPrice(payableTotal)}`}`}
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

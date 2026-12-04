"use client";

import { useState } from "react";

export function ShiprocketBookingButton({
  orderId,
  awb,
  pickupRequested,
}: {
  orderId: string;
  awb?: string;
  pickupRequested: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function bookShipment() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch(`/api/admin/orders/${orderId}/shiprocket`, { method: "POST" });
      const result = await response.json() as { message?: string; awb?: string; courier?: string; pickupRequested?: boolean };
      if (!response.ok) throw new Error(result.message || "Could not book the shipment.");
      setMessage(`AWB ${result.awb || awb || "assigned"}${result.courier ? ` · ${result.courier}` : ""}. Pickup requested.`);
      window.location.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not book the shipment.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-5 border-t border-gallery-border pt-5">
      {awb && <p className="mb-3 text-sm text-muted">AWB: <span className="font-semibold text-ink">{awb}</span></p>}
      {message && <p role="status" className="mb-3 text-sm text-emerald-700">{message}</p>}
      {error && <p role="alert" className="mb-3 text-sm text-rose-700">{error}</p>}
      <button
        type="button"
        onClick={() => void bookShipment()}
        disabled={busy || (Boolean(awb) && pickupRequested)}
        className="rounded-full bg-primary px-5 py-3 text-sm font-medium text-white transition hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-60"
      >
        {busy ? "Booking shipment…" : awb ? pickupRequested ? "Pickup requested" : "Retry pickup request" : "Book Shiprocket shipment"}
      </button>
    </div>
  );
}

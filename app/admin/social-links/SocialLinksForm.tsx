"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type SocialLinks = {
  instagram: string;
  youtube: string;
};

function isSocialLinks(value: unknown): value is SocialLinks {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const links = value as Record<string, unknown>;
  return typeof links.instagram === "string" && typeof links.youtube === "string";
}

export default function SocialLinksForm() {
  const [links, setLinks] = useState<SocialLinks>({ instagram: "", youtube: "" });
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const loadInFlight = useRef(false);
  const saveInFlight = useRef(false);

  const loadLinks = useCallback(async () => {
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/admin/social-links", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load social links.");
      if (!isSocialLinks(data.links)) throw new Error("The server returned invalid social links. Please retry.");
      setLinks(data.links);
      setLoaded(true);
    } catch (cause) {
      setLoaded(false);
      setError(cause instanceof Error ? cause.message : "Could not load social links.");
    } finally {
      loadInFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLinks();
  }, [loadLinks]);

  async function saveLinks(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/social-links", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(links),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save social links.");
      if (!isSocialLinks(data.links)) throw new Error("The server saved the links but returned invalid values. Reload to confirm.");
      setLinks(data.links);
      setLoaded(true);
      setNotice("Social links saved. The homepage will use the updated URLs.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save social links.");
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  const inputClass = "mt-2 w-full rounded-xl border border-gallery-border bg-soft-cream px-4 py-3 text-sm text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/10";

  return (
    <form onSubmit={saveLinks} className="rounded-card border border-gallery-border bg-white p-6 shadow-card sm:p-8">
      {error && <p role="alert" className="mb-5 rounded-xl bg-rose-50 p-4 text-sm text-rose-800">{error}</p>}
      {notice && <p role="status" className="mb-5 rounded-xl bg-green-50 p-4 text-sm text-green-800">{notice}</p>}
      {loading ? (
        <p role="status" className="py-8 text-center text-sm text-gray-600">Loading social links…</p>
      ) : !loaded ? (
        <div className="py-8 text-center">
          <p className="text-sm text-gray-600">Social links could not be loaded, so they cannot be edited safely.</p>
          <button type="button" onClick={() => void loadLinks()} disabled={loading} className="mt-4 rounded-full border border-gallery-border px-4 py-2 text-sm font-medium transition hover:bg-soft-pink disabled:opacity-60">Retry loading</button>
        </div>
      ) : (
        <>
          <label className="block text-sm font-medium">
            Instagram profile URL
            <input
              type="url"
              required
              maxLength={500}
              value={links.instagram}
              onChange={(event) => setLinks((current) => ({ ...current, instagram: event.target.value }))}
              className={inputClass}
              placeholder="https://www.instagram.com/your-profile/"
            />
          </label>
          <label className="mt-5 block text-sm font-medium">
            YouTube channel URL
            <input
              type="url"
              required
              maxLength={500}
              value={links.youtube}
              onChange={(event) => setLinks((current) => ({ ...current, youtube: event.target.value }))}
              className={inputClass}
              placeholder="https://www.youtube.com/@your-channel"
            />
          </label>
          <p className="mt-4 text-sm text-muted">Use HTTPS profile or channel links. These URLs update the social cards on the homepage.</p>
          <button type="submit" disabled={saving || loading || !loaded} className="mt-6 rounded-full bg-primary px-6 py-3 text-sm font-medium text-white transition hover:bg-primary-dark disabled:cursor-wait disabled:opacity-60">
            {saving ? "Saving…" : "Save Social Links"}
          </button>
        </>
      )}
    </form>
  );
}

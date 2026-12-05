import Link from "next/link";
import SocialLinksForm from "./SocialLinksForm";

export const runtime = "nodejs";

export default function AdminSocialLinksPage() {
  return (
    <main className="min-h-screen bg-gallery-paper text-ink">
      <div className="page-container-narrow section-space max-w-3xl">
        <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="editorial-eyebrow">Gallery of Arts</p>
            <h1 className="mt-3 font-display text-3xl font-medium md:text-4xl">Social Links</h1>
            <p className="mt-2 text-sm text-muted">Update the Instagram and YouTube links shown on the homepage.</p>
          </div>
          <Link href="/admin" className="rounded-full border border-gallery-border bg-white px-4 py-3 text-sm font-medium transition hover:bg-soft-pink">Admin dashboard</Link>
        </header>
        <SocialLinksForm />
      </div>
    </main>
  );
}

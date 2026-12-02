"use client";

import ShopProductCard from "@/components/shop/ShopProductCard";
import { useWishlist } from "@/context/WishlistProvider";
import type { StoreProduct } from "@/types";
import { Heart } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

async function fetchWishlistProducts(ids: string[]): Promise<StoreProduct[]> {
  const batches: string[][] = [];
  for (let index = 0; index < ids.length; index += 50) {
    batches.push(ids.slice(index, index + 50));
  }

  const productBatches = await Promise.all(
    batches.map(async (batch) => {
      const response = await fetch(
        `/api/products?ids=${encodeURIComponent(batch.join(","))}`,
        { cache: "no-store" },
      );
      const data = (await response.json()) as {
        products?: StoreProduct[];
        error?: string;
      };
      if (!response.ok) {
        throw new Error(data.error || "Unable to load wishlist products.");
      }
      if (!Array.isArray(data.products)) {
        throw new Error("The wishlist response was invalid.");
      }
      return data.products;
    }),
  );

  return productBatches.flat();
}

export function WishlistContents() {
  const { items, hydrated, remove } = useWishlist();
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!hydrated) return;
    if (items.length === 0) {
      setProducts([]);
      setError("");
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setError("");

    void fetchWishlistProducts(items.map((item) => item.productId))
      .then((loadedProducts) => {
        if (!active) return;
        const availableIds = new Set(loadedProducts.map((product) => product.id));
        items.forEach((item) => {
          if (!availableIds.has(item.productId)) remove(item.productId);
        });
        setProducts(loadedProducts);
      })
      .catch((loadError: unknown) => {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : "Unable to load wishlist products.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [hydrated, items, remove, retry]);

  return (
    <main className="min-h-screen bg-gallery-paper">
      <div className="page-container section-space">
        <header className="mb-10">
          <p className="editorial-eyebrow">Saved for later</p>
          <h1 className="mt-3 font-serif text-4xl font-semibold tracking-tight text-ink md:text-5xl">
            My Wishlist
          </h1>
          <p className="mt-3 max-w-2xl leading-7 text-muted">
            Keep the handmade pieces you love in one place.
          </p>
        </header>

        {loading && (
          <p role="status" className="py-12 text-center text-muted">
            Loading your wishlist...
          </p>
        )}

        {!loading && error && (
          <div className="rounded-card border border-gallery-border bg-white p-8 text-center shadow-card">
            <p role="alert" className="text-muted">{error}</p>
            <button
              type="button"
              onClick={() => setRetry((current) => current + 1)}
              className="mt-5 rounded-full bg-primary px-6 py-3 font-medium text-white transition hover:bg-primary-dark"
            >
              Try again
            </button>
          </div>
        )}

        {!loading && !error && products.length === 0 && (
          <div className="rounded-card border border-gallery-border bg-white px-6 py-14 text-center shadow-card">
            <Heart aria-hidden="true" className="mx-auto h-10 w-10 text-primary" />
            <h2 className="mt-4 font-serif text-2xl font-semibold text-ink">
              Your wishlist is waiting for a favorite
            </h2>
            <p className="mx-auto mt-2 max-w-lg leading-7 text-muted">
              Tap the heart on any piece you love, and it will be saved here.
            </p>
            <Link
              href="/shop"
              className="mt-6 inline-flex rounded-full bg-primary px-6 py-3 font-medium text-white transition hover:bg-primary-dark"
            >
              Explore the shop
            </Link>
          </div>
        )}

        {!loading && !error && products.length > 0 && (
          <>
            <p className="mb-5 text-sm text-muted">
              {products.length} {products.length === 1 ? "piece" : "pieces"} saved
            </p>
            <div className="grid grid-cols-2 gap-3 sm:gap-5 md:grid-cols-3 lg:grid-cols-4">
              {products.map((product) => (
                <ShopProductCard key={product.id} product={product} />
              ))}
            </div>
          </>
        )}
      </div>
    </main>
  );
}

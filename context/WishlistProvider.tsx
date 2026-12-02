"use client";

import { readStorage, writeStorage } from "@/lib/storage";
import type { WishlistItem } from "@/types";
import { createContext, useContext, useEffect, useMemo, useState } from "react";

const KEY = "goa-wishlist";

interface WishlistContextValue {
  items: WishlistItem[];
  hydrated: boolean;
  toggle: (productId: string) => void;
  remove: (productId: string) => void;
  has: (productId: string) => boolean;
  count: number;
}

const WishlistContext = createContext<WishlistContextValue | null>(null);

function isWishlistItem(value: unknown): value is WishlistItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<WishlistItem>;
  return typeof item.productId === "string" && typeof item.addedAt === "string";
}

export function WishlistProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<WishlistItem[]>([]);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const saved = readStorage<unknown>(KEY, []);
    setItems(Array.isArray(saved) ? saved.filter(isWishlistItem) : []);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (hydrated) writeStorage(KEY, items);
  }, [hydrated, items]);

  const value = useMemo(
    () => ({
      items,
      hydrated,
      count: items.length,
      has: (productId: string) => items.some((item) => item.productId === productId),
      toggle: (productId: string) => {
        setItems((current) => {
          if (current.some((item) => item.productId === productId)) {
            return current.filter((item) => item.productId !== productId);
          }
          return [...current, { productId, addedAt: new Date().toISOString() }];
        });
      },
      remove: (productId: string) => {
        setItems((current) => current.filter((item) => item.productId !== productId));
      },
    }),
    [hydrated, items],
  );

  return <WishlistContext.Provider value={value}>{children}</WishlistContext.Provider>;
}

export function useWishlist() {
  const context = useContext(WishlistContext);
  if (!context) throw new Error("useWishlist must be used within WishlistProvider");
  return context;
}

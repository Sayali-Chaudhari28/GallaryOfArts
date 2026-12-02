import type { Metadata } from "next";
import { WishlistContents } from "@/components/products/WishlistContents";

export const metadata: Metadata = {
  title: "My Wishlist | Gallery of Arts",
  description: "View the handmade pieces you have saved to your wishlist.",
};

export default function WishlistPage() {
  return <WishlistContents />;
}

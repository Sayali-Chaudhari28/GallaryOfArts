import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/mongodb";
import {
  createShippingQuote,
  getCourierRates,
  isShiprocketEnabled,
  packProducts,
  ProductPackageDetailsError,
  ShiprocketAuthenticationError,
  ShippingInputError,
} from "@/lib/shiprocket";

export const runtime = "nodejs";

type RequestedItem = { productId: string; quantity: number };

export async function GET() {
  return NextResponse.json(
    { enabled: isShiprocketEnabled() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: Request) {
  if (!isShiprocketEnabled()) return NextResponse.json({ enabled: false });

  try {
    const session = await getSession();
    const body: unknown = await request.json();
    if (!isRecord(body) || typeof body.pincode !== "string" || !/^\d{6}$/.test(body.pincode) || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      return NextResponse.json({ message: "Enter a valid delivery PIN code and cart." }, { status: 400 });
    }
    const pincode = body.pincode;
    const email = session?.email || (typeof body.email === "string" ? body.email.trim().toLowerCase() : "");
    if (!session && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ message: "Enter a valid email address to request delivery rates." }, { status: 400 });
    }
    const ownerKey = session?.userId || `guest:${email}`;

    const quantities = new Map<string, number>();
    for (const raw of body.items) {
      if (!isRecord(raw) || typeof raw.productId !== "string" || !ObjectId.isValid(raw.productId) || !Number.isSafeInteger(raw.quantity) || Number(raw.quantity) < 1 || Number(raw.quantity) > 1000) {
        return NextResponse.json({ message: "The cart contains an invalid product or quantity." }, { status: 400 });
      }
      const quantity = (quantities.get(raw.productId) || 0) + Number(raw.quantity);
      if (quantity > 1000) return NextResponse.json({ message: "The cart quantity is too large." }, { status: 400 });
      quantities.set(raw.productId, quantity);
    }

    const db = await getDb();
    const ids = [...quantities.keys()].map((id) => new ObjectId(id));
    const products = await db.collection("products")
      .find({ _id: { $in: ids }, active: true })
      .toArray();
    if (products.length !== quantities.size) {
      return NextResponse.json({ message: "A product in your cart is no longer available." }, { status: 409 });
    }
    const items: RequestedItem[] = [...quantities].map(([productId, quantity]) => ({ productId, quantity }));
    const parcel = packProducts(items, products);
    const rates = await getCourierRates(pincode, parcel);
    const lowestRate = rates[0];
    return NextResponse.json({
      enabled: true,
      rates: [{
        courierId: lowestRate.courierId,
        courierName: lowestRate.courierName,
        amount: lowestRate.amount,
        quote: createShippingQuote({
          userId: ownerKey,
          pincode,
          items,
          parcel,
          courierId: lowestRate.courierId,
          courierName: lowestRate.courierName,
          amount: lowestRate.amount,
        }),
      }],
    });
  } catch (error) {
    console.error("Shiprocket rate lookup failed:", error);
    const authenticationFailed = error instanceof ShiprocketAuthenticationError;
    const message = authenticationFailed
      ? "Live delivery rates are temporarily unavailable. Please contact the shop for help."
      : error instanceof ProductPackageDetailsError
        ? "Live delivery rates are unavailable for one or more items. Please contact the shop."
        : error instanceof Error ? error.message : "Unable to load delivery rates.";
    return NextResponse.json(
      { enabled: true, message, retryable: !authenticationFailed },
      { status: authenticationFailed ? 503 : error instanceof ShippingInputError ? 422 : 502 },
    );
  }
}

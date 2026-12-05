import { NextResponse } from "next/server";
import { IndianPincodeLookupError, isIndianPincodeValid } from "@/lib/indian-pincode";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const pincode = new URL(request.url).searchParams.get("pincode") || "";
  if (!/^\d{6}$/.test(pincode)) {
    return NextResponse.json({ valid: false, message: "Enter a 6-digit PIN code." }, { status: 400 });
  }

  try {
    const valid = await isIndianPincodeValid(pincode);
    return NextResponse.json({ valid }, {
      headers: { "Cache-Control": "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600" },
    });
  } catch (error) {
    if (error instanceof IndianPincodeLookupError) {
      console.error("Indian PIN code lookup is unavailable:", error);
      return NextResponse.json(
        { valid: false, message: "PIN code verification is temporarily unavailable. Please try again." },
        { status: 503 },
      );
    }
    console.error("Indian PIN code validation failed:", error);
    return NextResponse.json({ valid: false, message: "Could not verify this PIN code." }, { status: 500 });
  }
}

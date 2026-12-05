import { NextResponse } from "next/server";
import { requireOwner } from "@/lib/permissions";
import { getSocialLinks, parseSocialLinks, saveSocialLinks } from "@/lib/social-links";

export const runtime = "nodejs";

function safeLogDetails(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown database error";
  return {
    name: error instanceof Error ? error.name : "UnknownError",
    message: message.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "[redacted MongoDB URI]"),
  };
}

export async function GET() {
  try {
    if (!(await requireOwner())) return NextResponse.json({ error: "Owner access required." }, { status: 403 });
    const links = await getSocialLinks();
    return NextResponse.json({ links }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Could not load admin social links from MongoDB:", safeLogDetails(error));
    return NextResponse.json({ error: "Could not load social links from the database. Please retry." }, {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function PUT(request: Request) {
  try {
    if (!(await requireOwner())) return NextResponse.json({ error: "Owner access required." }, { status: 403 });
    const body: unknown = await request.json().catch(() => null);
    const links = parseSocialLinks(body);
    if (!links) {
      return NextResponse.json({
        error: "Enter valid HTTPS Instagram and YouTube links.",
      }, { status: 400 });
    }

    await saveSocialLinks(links);
    return NextResponse.json({ ok: true, links });
  } catch (error) {
    console.error("Could not save admin social links to MongoDB:", safeLogDetails(error));
    return NextResponse.json({ error: "Could not save social links to the database. Please retry." }, { status: 500 });
  }
}

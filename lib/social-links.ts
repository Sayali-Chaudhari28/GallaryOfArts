import "server-only";

import { getDb } from "@/lib/mongodb";
import { siteConfig } from "@/config/site";

export type SocialLinks = {
  instagram: string;
  youtube: string;
};

export const DEFAULT_SOCIAL_LINKS: SocialLinks = {
  instagram: siteConfig.instagram,
  youtube: siteConfig.youtube,
};

type SocialLinksDocument = {
  _id: string;
  instagram?: unknown;
  youtube?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateSocialUrl(value: unknown, platform: "instagram" | "youtube") {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 500) return null;

  try {
    const url = new URL(value.trim());
    const allowedHosts = platform === "instagram"
      ? ["instagram.com", "www.instagram.com"]
      : ["youtube.com", "www.youtube.com", "youtu.be"];
    if (
      url.protocol !== "https:" ||
      !allowedHosts.includes(url.hostname.toLowerCase()) ||
      url.username ||
      url.password ||
      url.port
    ) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function parseSocialLinks(value: unknown): SocialLinks | null {
  if (!isRecord(value)) return null;
  const instagram = validateSocialUrl(value.instagram, "instagram");
  const youtube = validateSocialUrl(value.youtube, "youtube");
  if (!instagram || !youtube) return null;
  return { instagram, youtube };
}

export async function getSocialLinks(): Promise<SocialLinks> {
  const saved = await (await getDb())
    .collection<SocialLinksDocument>("site_settings")
    .findOne({ _id: "social-links" });
  if (!saved) return DEFAULT_SOCIAL_LINKS;

  return {
    instagram: validateSocialUrl(saved.instagram, "instagram") || DEFAULT_SOCIAL_LINKS.instagram,
    youtube: validateSocialUrl(saved.youtube, "youtube") || DEFAULT_SOCIAL_LINKS.youtube,
  };
}

export async function saveSocialLinks(links: SocialLinks): Promise<void> {
  await (await getDb()).collection<SocialLinksDocument>("site_settings").updateOne(
    { _id: "social-links" },
    { $set: { ...links, updatedAt: new Date().toISOString() } },
    { upsert: true },
  );
}

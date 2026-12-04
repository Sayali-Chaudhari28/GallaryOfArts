import type { ProductParcelFields } from "@/lib/shiprocket";

const parcelFields = ["weightKg", "lengthCm", "breadthCm", "heightCm"] as const;

export function parseProductParcel(value: unknown): Partial<ProductParcelFields> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const parsed: Partial<ProductParcelFields> = {};
  const values = parcelFields.map((field) => {
    const raw = body[field];
    if (raw === undefined || raw === null || raw === "") return undefined;
    const number = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(number) || number <= 0) return null;
    parsed[field] = number;
    return number;
  });
  if (values.some((entry) => entry === null)) return null;
  if (values.every((entry) => entry === undefined)) return {};
  if (values.some((entry) => entry === undefined)) return null;
  const weight = parsed.weightKg;
  const length = parsed.lengthCm;
  const breadth = parsed.breadthCm;
  const height = parsed.heightCm;
  if (
    typeof weight !== "number" ||
    typeof length !== "number" ||
    typeof breadth !== "number" ||
    typeof height !== "number" ||
    weight > 100 ||
    length > 200 ||
    breadth > 200 ||
    height > 200
  ) return null;
  return parsed;
}

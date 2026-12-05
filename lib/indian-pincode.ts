export class IndianPincodeLookupError extends Error {
  constructor() {
    super("Indian postal PIN code lookup is temporarily unavailable.");
    this.name = "IndianPincodeLookupError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function isIndianPincodeValid(pincode: string): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`https://api.postalpincode.in/pincode/${pincode}`, {
      next: { revalidate: 86400 },
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    throw new IndianPincodeLookupError();
  }

  if (!response.ok) throw new IndianPincodeLookupError();

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new IndianPincodeLookupError();
  }

  if (!Array.isArray(payload) || !isRecord(payload[0])) {
    throw new IndianPincodeLookupError();
  }

  const result = payload[0];
  if (result.Status === "Error") return false;
  if (result.Status !== "Success" || !Array.isArray(result.PostOffice)) {
    throw new IndianPincodeLookupError();
  }

  return result.PostOffice.some(
    (office) => isRecord(office) && office.Pincode === pincode,
  );
}

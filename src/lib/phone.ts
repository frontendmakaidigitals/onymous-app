// lib/phone.ts
import { parsePhoneNumberFromString, CountryCode } from "libphonenumber-js";


export function toE164(raw: string | null | undefined, country?: string | null): string | null {
  if (!raw) return null;
  const parsed = parsePhoneNumberFromString(raw, (country ?? undefined) as CountryCode | undefined);
  return parsed?.isValid() ? parsed.number : null;
}

// Fallback when an order carries no country: the store's currency says where it sells.
const CURRENCY_COUNTRY: Record<string, string> = {
  AED: "AE", SAR: "SA", QAR: "QA", KWD: "KW", BHD: "BH", OMR: "OM",
  INR: "IN", EGP: "EG", JOD: "JO", PKR: "PK", GBP: "GB", USD: "US",
};
export const countryForCurrency = (currency: string | null | undefined) =>
  CURRENCY_COUNTRY[(currency ?? "").toUpperCase()] ?? null;

/**
 * First phone that parses to a valid E.164 number. Each raw number is tried against every
 * candidate country in order (a number that already starts with + ignores the country).
 */
export function firstE164(
  raws: (string | null | undefined)[],
  countries: (string | null | undefined)[],
): string | null {
  const list = [...new Set(countries.filter((c): c is string => !!c)), undefined];
  for (const raw of raws) {
    if (!raw) continue;
    for (const c of list) {
      const e = toE164(raw, c);
      if (e) return e;
    }
  }
  return null;
}

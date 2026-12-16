import { FingerprintJsServerApiClient, Region } from "@fingerprintjs/fingerprintjs-pro-server-api";
import redis from "@/lib/redis";
import { chargeFingerprint } from "@/lib/fingerprint/usage";

const client = new FingerprintJsServerApiClient({
  apiKey: process.env.FP_SECRET_API_KEY!,
  region: Region.AP,
});

export type DeviceSignal = {
  visitorId: string;
  confidence: number;
  risky: boolean;          // VPN / bot / tampering / incognito etc.
  riskReasons: string[];   // which of those, for the logs
  ipCountry: string | null;
};

const MAX_AGE_MS = 10 * 60 * 1000; // covers a slow OTP entry

/**
 * The browser only sends a requestId; the real visitorId comes from
 * Fingerprint's server API, so a faked visitorId is useless.
 */
export async function verifyDevice(
  requestId: string | null | undefined,
  shop: string | null | undefined,
  /** OTP login: identify even if the store has recognition off (see fingerprintAllowedAtLogin) */
  atLogin = false,
): Promise<DeviceSignal | null> {
  if (!requestId) return null;

  // Single-use: a captured requestId can't be replayed
  const fresh = await redis.set(`gc:fpreq:${requestId}`, "1", "EX", 900, "NX");
  if (fresh !== "OK") {
    console.info("[fingerprint] requestId already used");
    return null;
  }

  // Counted once per identification; ignored when the store has it off or is over its monthly limit
  if (!(await chargeFingerprint(shop, atLogin))) {
    console.info("[fingerprint] store has it off or is over its monthly limit", shop);
    return null;
  }

  try {
    const event: any = await client.getEvent(requestId);
    const p = event?.products ?? {};
    const id = p.identification?.data;
    if (!id?.visitorId) {
      console.info("[fingerprint] event has no visitorId");
      return null;
    }
    if (id.timestamp && Date.now() - id.timestamp > MAX_AGE_MS) {
      console.info("[fingerprint] event too old");
      return null;
    }

    const bot = p.botd?.data?.bot?.result;
    const riskReasons = [
      p.vpn?.data?.result === true && "vpn",
      !!bot && bot !== "notDetected" && "bot",
      p.tampering?.data?.result === true && "tampering",
      p.virtualMachine?.data?.result === true && "virtualMachine",
      id.incognito === true && "incognito",
    ].filter((r): r is string => !!r);
    const risky = riskReasons.length > 0;

    return {
      visitorId: id.visitorId,
      confidence: id.confidence?.score ?? 0,
      risky,
      riskReasons,
      ipCountry: p.ipInfo?.data?.v4?.geolocation?.country?.code ?? null,
    };
  } catch (err) {
    console.error("[fingerprint] getEvent failed:", err);
    return null; // fail closed: just no fingerprint for this login
  }
}
// Dashboard stats: how many shoppers were recognised, and by which method. Never blocks or fails
// a login: a write error is only logged.
import { prisma } from "@/lib/prisma";
import redis from "@/lib/redis";

export type RecognitionVia = "cookie" | "fingerprint" | "otp";

export async function recordRecognition(e: {
  shop: string;
  via: RecognitionVia;
  matched: boolean;
  customerId?: string | null;
  /** Count the same device once per hour (a cookie match happens on every page load). */
  dedupe?: string;
}): Promise<void> {
  try {
    if (e.dedupe && !(await redis.set(`gc:recev:${e.via}:${e.dedupe}`, "1", "EX", 3600, "NX"))) return;
    const store = await prisma.store.findUnique({
      where: { shopDomain: e.shop.toLowerCase() },
      select: { id: true },
    });
    if (!store) return;
    await prisma.recognitionEvent.create({
      data: { storeId: store.id, via: e.via, matched: e.matched, customerId: e.customerId ?? null },
    });
  } catch (err) {
    console.warn("[recognition] could not record event", err);
  }
}

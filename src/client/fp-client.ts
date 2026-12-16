"use client";
import * as FingerprintJS from "@fingerprintjs/fingerprintjs-pro";

let agentPromise: Promise<FingerprintJS.Agent> | null = null;
// Each identification is billed. Off until the page bootstrap says the store allows it
// (fingerprinting on, and under its monthly limit; see src/lib/fingerprint/usage.ts).
let allowed = false; // to recognise a visitor: the store has fingerprinting on
let allowedAtLogin = false; // at OTP login: every store saves the device, on or off

export function setFingerprintAllowed(on: boolean, atLogin: boolean) {
    allowed = on;
    allowedAtLogin = atLogin;
}

function loadAgent() {
    agentPromise ??= FingerprintJS.load({
        apiKey: process.env.NEXT_PUBLIC_FP_PUBLIC_KEY!,
        region: "ap",
    });
    return agentPromise;
}

/** Start loading early (e.g. when the OTP screen opens) so verify isn't slowed down. */
export function preloadFingerprint() {
    if (!allowedAtLogin) return;
    loadAgent().catch(() => { });
}

/** Returns a requestId, or undefined if blocked/slow. Never throws. */
export async function getFpRequestId(atLogin = false): Promise<string | undefined> {
    if (!(atLogin ? allowedAtLogin : allowed)) return undefined;
    try {
        const agent = await loadAgent();
        const result = await agent.get({ timeout: 3000 });
        return result.requestId;
    } catch (err) {
        console.warn("[fp] identification failed:", err);
        return undefined;
    }
}
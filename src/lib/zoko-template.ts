// Telling recovery messages apart from the account's other WhatsApp messages (order
// confirmations and the like). Zoko's status webhooks carry no template, so it is looked up
// by message id. Same rule in both apps: keep in sync.

/** Templates that never count as a recovery message. */
export const NON_RECOVERY_PATTERN = "^(post_purchase|order_confirm)";
export const isNonRecovery = (template: string | null | undefined) =>
  !!template && new RegExp(NON_RECOVERY_PATTERN, "i").test(template);

/** The template a Zoko message used; null without ZOKO_API_KEY or if Zoko can't say. */
export async function zokoTemplate(messageId: string): Promise<string | null> {
  const key = process.env.ZOKO_API_KEY;
  if (!key || !/^[0-9a-f-]{36}$/i.test(messageId)) return null;
  try {
    const res = await fetch(`https://chat.zoko.io/v2/message/${messageId}`, {
      headers: { apikey: key },
      signal: AbortSignal.timeout(3000), // the webhook has to answer within 5s
    });
    if (!res.ok) return null;
    const { templateId } = (await res.json()) as { templateId?: unknown };
    return typeof templateId === "string" && templateId ? templateId : null;
  } catch {
    return null;
  }
}

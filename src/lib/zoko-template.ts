// Telling recovery messages apart from the account's other WhatsApp messages (order
// confirmations and the like). Zoko's status webhooks carry no template, so it is looked up
// by message id. Same rule in both apps: keep in sync.

/**
 * Only these templates are recovery messages. Order tracking, post-purchase, support and chat
 * messages reach the same phones and must not count. A message we could not look up has no
 * template and still counts.
 */
export const RECOVERY_PATTERN = "^(initiated_checkout|abandoned)";
export const isNonRecovery = (template: string | null | undefined) =>
  !!template && !new RegExp(RECOVERY_PATTERN, "i").test(template);
/** Label for a message Zoko knows but that used no template (a chat reply). */
export const NO_TEMPLATE = "chat_message";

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
    const { templateId, type } = (await res.json()) as { templateId?: unknown; type?: unknown };
    if (typeof templateId === "string" && templateId) return templateId;
    // only a message Zoko describes as something other than a template is known to be chat
    return typeof type === "string" && !/template/i.test(type) ? NO_TEMPLATE : null;
  } catch {
    return null;
  }
}

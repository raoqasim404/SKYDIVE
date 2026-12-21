import { resolveContact, type Contact, type ContactStore } from "./contacts";
export type MessagingResult = { status: "sent" | "failed" | "needs_user" | "unverified"; message: string };
export interface MessageAdapter {
  confirmUntrusted(contact: Contact): Promise<boolean>;
  openWhatsApp(url: string): Promise<void>;
  readWhatsAppState(): Promise<{ composeName: string | null; composeText?: string | null; bubbles: string[] }>;
  typeWhatsApp(name: string, text: string): Promise<void>;
  pressEnter(): Promise<void>;
  readEmailState(): Promise<{ recipient: string | null; subject: string | null; body: string | null; attachments: string[] }>;
  createEmailDraft(to: string, subject: string, body: string, attachment?: string): Promise<void>;
  sendEmailOnce(): Promise<void>;
}
const attemptLedgers = new WeakMap<MessageAdapter, Set<string>>();
function ledgerFor(adapter: MessageAdapter): Set<string> {
  let ledger = attemptLedgers.get(adapter);
  if (!ledger) { ledger = new Set<string>(); attemptLedgers.set(adapter, ledger); }
  return ledger;
}
export function clearMessageAttemptLedgerForTests(adapter?: MessageAdapter): void { if (adapter) attemptLedgers.delete(adapter); }
export async function sendMessage(store: ContactStore, adapter: MessageAdapter, contactName: string, text: string): Promise<MessagingResult> {
  const resolved = await resolveContact(store, contactName);
  if (resolved.status !== "found") return { status: "needs_user", message: resolved.status === "unknown" ? `Unknown contact ${JSON.stringify(contactName)}; ask for exact recipient details.` : `Ambiguous contact; ask which one: ${resolved.candidates.map((c) => c.name).join(", ")}` };
  const contact = resolved.contact;
  if (!contact.phone) return { status: "needs_user", message: `${contact.name} has no phone number on file.` };
  if (!contact.trusted && !(await adapter.confirmUntrusted(contact))) return { status: "needs_user", message: `Confirmation required before messaging untrusted contact ${contact.name}.` };
  const key = `wa:${contact.id}:${text}`;
  const attempted = ledgerFor(adapter);
  if (attempted.has(key)) return { status: "needs_user", message: "This message was already attempted; automatic resend is blocked. Verify manually before any new attempt." };
  attempted.add(key);
  const url = `whatsapp://send?phone=${encodeURIComponent(contact.phone)}&text=${encodeURIComponent(text)}`;
  try {
    await adapter.openWhatsApp(url);
    const before = await adapter.readWhatsAppState();
    if (!before.composeName || before.composeName.trim().toLocaleLowerCase() !== contact.name.trim().toLocaleLowerCase()) return { status: "unverified", message: "WhatsApp compose recipient did not exactly match; message not typed or sent." };
    // Deep links commonly prefill the compose box. Only populate it when its current
    // value is not already exactly the requested text, avoiding a duplicated message.
    if (before.composeText !== text) await adapter.typeWhatsApp(before.composeName, text);
    await adapter.pressEnter();
    const after = await adapter.readWhatsAppState();
    return after.bubbles.filter((bubble) => bubble === text).length > before.bubbles.filter((bubble) => bubble === text).length
      ? { status: "sent", message: `Verified new message bubble for ${contact.name}.` }
      : { status: "unverified", message: "Enter was pressed once; outgoing bubble was not verified. Do not resend automatically." };
  } catch (error) { return { status: "unverified", message: `Message attempt stopped without retry: ${error instanceof Error ? error.message : String(error)}` }; }
}
export async function sendEmail(store: ContactStore, adapter: MessageAdapter, contactName: string, subject: string, body: string, attachment?: string): Promise<MessagingResult> {
  const resolved = await resolveContact(store, contactName);
  if (resolved.status !== "found") return { status: "needs_user", message: resolved.status === "unknown" ? `Unknown contact ${JSON.stringify(contactName)}; ask for exact recipient details.` : `Ambiguous contact; ask which one: ${resolved.candidates.map((c) => c.name).join(", ")}` };
  const contact = resolved.contact;
  if (!contact.email) return { status: "needs_user", message: `${contact.name} has no email address on file.` };
  if (!contact.trusted && !(await adapter.confirmUntrusted(contact))) return { status: "needs_user", message: `Confirmation required before emailing untrusted contact ${contact.name}.` };
  const key = `email:${contact.id}:${subject}:${body}:${attachment ?? ""}`;
  const attempted = ledgerFor(adapter);
  if (attempted.has(key)) return { status: "needs_user", message: "This email was already attempted; automatic resend is blocked." };
  attempted.add(key);
  try {
    await adapter.createEmailDraft(contact.email, subject, body, attachment);
    const draft = await adapter.readEmailState();
    if (draft.recipient?.trim().toLocaleLowerCase() !== contact.email.trim().toLocaleLowerCase() || draft.subject !== subject || draft.body !== body || (attachment && !draft.attachments.includes(attachment))) return { status: "unverified", message: "Draft recipient, subject, body, or attachment failed verification; not sent." };
    await adapter.sendEmailOnce();
    return { status: "sent", message: `Sent one verified email to ${contact.name}.` };
  } catch (error) { return { status: "unverified", message: `Email attempt stopped without retry: ${error instanceof Error ? error.message : String(error)}` }; }
}

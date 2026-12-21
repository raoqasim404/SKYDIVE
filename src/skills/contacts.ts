export interface Contact {
  id: string;
  name: string;
  aliases: string[];
  phone?: string;
  email?: string;
  trusted: boolean;
}
export interface ContactStore { list(): Promise<Contact[]>; save(contact: Contact): Promise<void> }
export function createContact(input: Omit<Contact, "trusted"> & { trusted?: boolean }): Contact {
  return { ...input, aliases: [...input.aliases], trusted: input.trusted ?? false };
}
export type ContactResolution = { status: "found"; contact: Contact } | { status: "unknown" | "ambiguous"; candidates: Contact[] };
const norm = (text: string) => text.trim().toLocaleLowerCase();
export async function resolveContact(store: ContactStore, query: string): Promise<ContactResolution> {
  const q = norm(query);
  if (!q) return { status: "unknown", candidates: [] };
  const contacts = await store.list();
  const exact = contacts.filter((contact) => [contact.name, ...contact.aliases].some((value) => norm(value) === q));
  if (exact.length === 1) return { status: "found", contact: exact[0] };
  if (exact.length > 1) return { status: "ambiguous", candidates: exact };
  const partial = contacts.filter((contact) => [contact.name, ...contact.aliases].some((value) => norm(value).includes(q)));
  return partial.length === 1 ? { status: "found", contact: partial[0] } : { status: partial.length ? "ambiguous" : "unknown", candidates: partial };
}

export class LocalContactStore implements ContactStore {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem">, private readonly key = "skydive.contacts.v1") {}
  async list(): Promise<Contact[]> {
    try { const parsed: unknown = JSON.parse(this.storage.getItem(this.key) ?? "[]"); return Array.isArray(parsed) ? parsed.filter(isContact) : []; }
    catch { return []; }
  }
  async save(contact: Contact): Promise<void> {
    if (!contact.id.trim() || !contact.name.trim()) throw new Error("Contact requires stable id and name");
    const list = await this.list();
    const index = list.findIndex((item) => item.id === contact.id);
    if (index >= 0) list[index] = { ...contact, aliases: [...contact.aliases] };
    else list.push({ ...contact, aliases: [...contact.aliases] });
    this.storage.setItem(this.key, JSON.stringify(list));
  }
}
function isContact(value: unknown): value is Contact {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Contact>;
  return typeof item.id === "string" && typeof item.name === "string" && Array.isArray(item.aliases) && typeof item.trusted === "boolean";
}

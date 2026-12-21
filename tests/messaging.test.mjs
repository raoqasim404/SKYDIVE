import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function compile(rel, req = () => ({})) {
  const source = fs.readFileSync(path.join(root, rel), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} }; new Function("module", "exports", "require", js)(mod, mod.exports, req); return mod.exports;
}
const contactsMod = compile("src/skills/contacts.ts");
const messaging = compile("src/skills/messaging.ts", (id) => id === "./contacts" ? contactsMod : {});
test("new contacts default to untrusted and local store updates by stable id", async () => {
  const storage = { data: new Map(), getItem(key) { return this.data.get(key) ?? null; }, setItem(key, value) { this.data.set(key, value); } };
  const local = new contactsMod.LocalContactStore(storage);
  const created = contactsMod.createContact({ id: "c1", name: "Example", aliases: [], email: "e@example.test" });
  assert.equal(created.trusted, false);
  await local.save(created);
  await local.save({ ...created, name: "Updated" });
  assert.equal((await local.list()).length, 1);
  assert.equal((await local.list())[0].name, "Updated");
});
const contact = { id: "fixture-self", name: "Fixture User", aliases: ["Test User"], phone: "+15550001111", email: "fixture@example.test", trusted: true };
const store = { list: async () => [contact] };
function adapter(overrides = {}) {
  const state = { composeName: "Fixture User", bubbles: [], recipient: contact.email, subject: "Subject", body: "Body", attachments: ["doc.txt"], sent: 0, enters: 0, confirmed: 0 };
  return { state,
    confirmUntrusted: async () => { state.confirmed++; return true; },
    openWhatsApp: async (url) => { state.url = url; },
    readWhatsAppState: async () => ({ composeName: state.composeName, bubbles: [...state.bubbles] }),
    typeWhatsApp: async (_name, text) => { state.composed = text; },
    pressEnter: async () => { state.enters++; state.bubbles.push(state.composed); },
    readEmailState: async () => ({ recipient: state.recipient, subject: state.subject, body: state.body, attachments: state.attachments }),
    createEmailDraft: async () => { state.drafted = true; },
    sendEmailOnce: async () => { state.sent++; },
    ...overrides,
  };
}
test("fake target WhatsApp send verifies compose recipient, presses Enter once and blocks retry", async () => {
  const app = adapter();
  const first = await messaging.sendMessage(store, app, "Test User", "hello from fixture");
  assert.equal(first.status, "sent"); assert.equal(app.state.enters, 1);
  assert.match(app.state.url, /whatsapp:\/\/send\?phone=/);
  const retry = await messaging.sendMessage(store, app, "Fixture User", "hello from fixture");
  assert.equal(retry.status, "needs_user"); assert.equal(app.state.enters, 1);
  const prefilled = adapter({ readWhatsAppState: async () => ({ composeName: "Fixture User", composeText: "already filled", bubbles: [] }), typeWhatsApp: async () => assert.fail("must not duplicate prefilled text"), pressEnter: async () => {} });
  assert.notEqual((await messaging.sendMessage(store, prefilled, "Fixture User", "already filled")).status, "sent");
});
test("unknown and ambiguous recipients stop before sending; untrusted contact requires confirmation", async () => {
  const app = adapter();
  assert.equal((await messaging.sendMessage(store, app, "nobody", "hi")).status, "needs_user");
  const duplicates = { list: async () => [contact, { ...contact, id: "other", name: "Other", aliases: ["Test User"] }] };
  assert.equal((await messaging.sendMessage(duplicates, app, "Test User", "hi")).status, "needs_user");
  const untrusted = { list: async () => [{ ...contact, trusted: false }] };
  const denied = adapter({ confirmUntrusted: async () => false });
  assert.equal((await messaging.sendMessage(untrusted, denied, "Fixture User", "hi")).status, "needs_user");
  assert.equal(denied.state.enters, 0);
});
test("email verifies exact draft fields and attachment before one send", async () => {
  const app = adapter();
  const result = await messaging.sendEmail(store, app, "Fixture User", "Subject", "Body", "doc.txt");
  assert.equal(result.status, "sent"); assert.equal(app.state.sent, 1);
  const bad = adapter({ readEmailState: async () => ({ recipient: "wrong@example.test", subject: "Subject", body: "Body", attachments: [] }) });
  assert.equal((await messaging.sendEmail(store, bad, "Fixture User", "Subject", "Body", "doc.txt")).status, "unverified");
  assert.equal(bad.state.sent, 0);
});

#!/usr/bin/env node
/**
 * Offline deterministic E2E harness for the isolated chat fixture. It drives the
 * same observable UI controls/actions as SKYDIVE tools (search, click, type, send),
 * without a model, browser account, or external network. `--reorder-race` deliberately
 * keeps a positional contact index across a reorder to reproduce the stale-index bug.
 */
import { performance } from 'node:perf_hooks';

function fixture({ delayed = false } = {}) {
  const contacts = [
    { id: 'alex-chen', name: 'Alex Chen', messages: [] },
    { id: 'alex-cheng', name: 'Alex Cheng', messages: [] },
    { id: 'sam-lee', name: 'Sam Lee', messages: [] },
  ];
  let order = [...contacts];
  let selected = null;
  let isDelayed = delayed;
  const resolve = (query) => order.filter((c) => c.name.toLowerCase() === query.toLowerCase());
  return {
    search: resolve,
    list: () => [...order],
    reorder: () => { order = [order[1], order[0], ...order.slice(2)]; },
    enableDelay: () => { isDelayed = true; },
    async clickContact(contactId) {
      const contact = order.find((c) => c.id === contactId);
      if (!contact) return { ok: false, reason: 'not_found' };
      if (isDelayed) await new Promise((resolveDelay) => setTimeout(resolveDelay, 650));
      selected = contact;
      return { ok: true, contactId: contact.id };
    },
    send(text) {
      if (!selected) return { ok: false, reason: 'no_contact' };
      selected.messages.push(text);
      return { ok: true, contactId: selected.id };
    },
    get selectedId() { return selected?.id ?? null; },
    get messages() { return selected?.messages ?? []; },
  };
}

/** Tool-shaped adapter: deliberately uses stable identity after fresh inspection. */
export async function runCase({ race = false, delayed = false } = {}) {
  const app = fixture({ delayed });
  const started = performance.now();
  let successes = 0;
  const matches = app.search('Alex Chen');
  if (matches.length !== 1 || matches[0].id !== 'alex-chen') return { ok: false, elapsedMs: performance.now() - started, reason: 'ambiguous_contact' };

  if (race) {
    // Reproduces the bug: retain index zero, list changes, then click stale index.
    const staleIndex = 0;
    app.reorder();
    const wrongTarget = app.list()[staleIndex];
    const clicked = await app.clickContact(wrongTarget.id);
    if (!clicked.ok || app.selectedId !== 'alex-cheng') return { ok: false, elapsedMs: performance.now() - started, reason: 'race_not_reproduced' };
    return { ok: false, reproducedWrongClick: true, elapsedMs: performance.now() - started, expected: 'alex-chen', actual: app.selectedId, successes };
  }

  // Re-inspect after list changes; resolve by exact accessible name, not ordinal.
  app.reorder();
  const refreshed = app.search('Alex Chen');
  if (refreshed.length !== 1) return { ok: false, elapsedMs: performance.now() - started, reason: 'ambiguous_after_reorder' };
  const clicked = await app.clickContact(refreshed[0].id);
  if (!clicked.ok || app.selectedId !== 'alex-chen') return { ok: false, elapsedMs: performance.now() - started, reason: 'wrong_contact' };
  successes++;
  const sent = app.send('Fixture message — safe local test');
  if (sent.ok && app.messages.length === 1) successes++;
  return { ok: successes === 2, successes, total: 2, elapsedMs: performance.now() - started, selected: app.selectedId, delayed };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const args = new Set(process.argv.slice(2));
  const result = await runCase({ race: args.has('--reorder-race'), delayed: args.has('--delayed') });
  console.log(JSON.stringify(result, null, 2));
  if (args.has('--reorder-race')) process.exit(result.reproducedWrongClick ? 0 : 1);
  process.exit(result.ok ? 0 : 1);
}

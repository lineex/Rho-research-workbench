import test from 'node:test';
import assert from 'node:assert/strict';
import { ZoteroDocuments } from '../dist/zotero-documents.js';
const owner = { principalId: 'operator', projectId: 'p', path: 'manuscript.docx' };
const id = '12345678-1234-1234-1234-123456789abc';
const docId = '12345678-1234-1234-1234-123456789def';
const tick = () => new Promise(r => setTimeout(r, 15));
function fixture(t, packets) {
  const calls = [];
  const service = new ZoteroDocuments(async (url, options) => { calls.push({ url, options, body: JSON.parse(options.body) }); const packet = packets.shift();
    if (packet instanceof Response) return packet; if (packet instanceof Error) throw packet;
    if (typeof packet === 'function') return packet(); return Response.json(packet); });
  t.after(() => service.close()); return { service, calls };
}
const active = { command: 'Application.getActiveDocument', arguments: [] };
const complete = { command: 'Document.complete', arguments: [docId] };
test('connector commands are fixed-loopback, lease-scoped, replayable and terminate without replying to complete', async t => {
  const { service: s, calls } = fixture(t, [active, complete]);
  s.start(owner, id, 'refresh', docId); await tick();
  assert.deepEqual(s.start(owner, id, 'refresh', docId).request, active); assert.equal(calls.length, 1);
  assert.throws(() => s.start(owner, id, 'setDocPrefs', docId), /reused/);
  assert.throws(() => s.start(owner, id + 'x', 'refresh', docId), /active/);
  assert.throws(() => s.poll({ ...owner, projectId: 'other' }, id), /another document/);
  const reply = { documentID: docId };
  s.respond(owner, id, 1, reply); s.respond(owner, id, 1, reply); await tick();
  assert.equal(s.poll(owner, id).done, true); assert.equal(calls.length, 2);
  s.respond(owner, id, 1, reply); assert.equal(calls.length, 2);
  assert.throws(() => s.respond(owner, id, 1, { documentID: 'changed' }), /differently/);
  assert.equal(calls[0].url, 'http://127.0.0.1:23119/connector/document/execCommand');
  assert.equal(calls[1].url, 'http://127.0.0.1:23119/connector/document/respond');
  assert.equal(calls[0].options.redirect, 'error'); assert.deepEqual(calls[0].body, { command: 'refresh', docId });
});
test('cancellation drains native error prompts through complete instead of abandoning Zotero lock', async t => {
  const { service: s, calls } = fixture(t, [active, { command: 'Document.displayAlert', arguments: [docId, 'cancel', 0, 0] }, complete]);
  s.start(owner, id, 'refresh', docId); await tick(); s.cancel(owner, id); await tick();
  assert.equal(s.poll(owner, id).done, true); assert.equal(s.poll(owner, id).cancelled, true);
  assert.equal(calls[1].body.error, 'Alert'); assert.equal(calls[2].body, 0);
});
test('idle/disconnected browser transaction is cleaned up', async t => {
  const calls = []; const packets = [active, complete];
  const s = new ZoteroDocuments(async (_, options) => { calls.push(JSON.parse(options.body)); return Response.json(packets.shift()); }, 20);
  t.after(() => s.close()); s.start(owner, id, 'refresh', docId); await new Promise(r => setTimeout(r, 80));
  assert.equal(s.poll(owner, id).done, true); assert.equal(calls[1].error, 'Alert');
});
test('native dialog in flight is drained when it next yields after cancellation', async t => {
  let release; const pending = new Promise(resolve => release = resolve);
  const { service: s } = fixture(t, [() => pending, complete]);
  s.start(owner, id, 'refresh', docId); s.cancel(owner, id); assert.equal(s.poll(owner, id).pending, true);
  release(Response.json(active)); await tick(); assert.equal(s.poll(owner, id).done, true);
});
for (const [name, response, pattern] of [
  ['offline', new TypeError('offline'), /offline/], ['busy', new Response('', { status: 503 }), /active citation dialog/],
  ['bad JSON', new Response('{'), /JSON/], ['invalid command', Response.json({ command: 3 }), /invalid document command/],
  ['oversized command', new Response('x'.repeat(2 * 1024 * 1024 + 1)), /2 MiB/],
]) test(name + ' produces a bounded actionable error', async t => {
  const { service: s } = fixture(t, [response]); s.start(owner, id, 'refresh', docId); await tick();
  const status = s.poll(owner, id); assert.equal(status.done, true); assert.match(status.error, pattern);
});
test('invalid commands, identities and over-budget responses are rejected before network writes', async t => {
  const { service: s, calls } = fixture(t, [active]);
  for (const cmd of ['removeCodes', 'addNote', 'http://example.test']) assert.throws(() => s.start(owner, id, cmd, docId), /Unknown/);
  assert.throws(() => s.start(owner, 'short', 'refresh', docId), /identity/);
  s.start(owner, id, 'refresh', docId); await tick();
  assert.throws(() => s.respond(owner, id, 999, null), /no longer/);
  assert.throws(() => s.respond(owner, id, 1, 'x'.repeat(2 * 1024 * 1024)), /2 MiB/);
  assert.equal(calls.length, 1);
  // Cancel with a complete fixture before shutdown to avoid a dangling native transaction.
});

test('configurable connector port stays loopback-only and rejects invalid ports', async () => {
  for (const port of ['0', '80', '65536', '23119/path', 'remote.test', 'http://remote.test']) assert.throws(() => new ZoteroDocuments(fetch, 60000, port), /local port/);
  let called;
  const service = new ZoteroDocuments(async url => { called = url; return Response.json({ command: 'Document.complete', arguments: [] }); }, 60000, '23121');
  service.start(owner, id, 'refresh', docId); await tick();
  assert.equal(called, 'http://127.0.0.1:23121/connector/document/execCommand'); service.close();
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_STATES,
  parseAgentStatusPayload,
  createOsc7501Scanner,
  normalizeRecordStatus,
  structuredStatusUpdate,
  needsAttention,
  createAgentStatusStore,
} from '../web/agent-status.js';

const enc = new TextEncoder();
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

// Build a raw OSC 7501 sequence: ESC ] 7501 ; <payload> <terminator>.
function osc(payload, terminator = 'bel') {
  const tail = terminator === 'st' ? [0x1b, 0x5c] : [0x07];
  return Uint8Array.from([0x1b, 0x5d, ...enc.encode(`7501;${payload}`), ...tail]);
}

function collect(chunks) {
  const records = [];
  const scanner = createOsc7501Scanner((record) => records.push(record));
  for (const chunk of chunks) scanner.feed(chunk);
  return records;
}

// ---------------------------------------------------------------- payload parsing

test('parses every valid agent state', () => {
  for (const state of AGENT_STATES) {
    assert.deepEqual(parseAgentStatusPayload(`state=${state}`), { state });
  }
});

test('parses a full working report with app and progress', () => {
  assert.deepEqual(parseAgentStatusPayload('state=working:app=claude-code:progress=42'), {
    state: 'working', app: 'claude-code', progress: 42,
  });
});

test('parses blocked with kind and base64 msg (live-capture fixture)', () => {
  // Exactly what claude emitted in the scratch-core probe; core decoded msg to
  // "Allow edit?". The wire payload carries it base64-encoded.
  assert.deepEqual(parseAgentStatusPayload('state=blocked:kind=permission:msg=QWxsb3cgZWRpdD8='), {
    state: 'blocked', kind: 'permission', msg: 'Allow edit?',
  });
});

test('decodes base64 msg and title, protecting delimiters inside the text', () => {
  const msg = 'Allow: edit=yes? really';
  const title = 'a:b=c';
  const record = parseAgentStatusPayload(`state=blocked:kind=question:msg=${b64(msg)}:title=${b64(title)}`);
  assert.equal(record.msg, msg);
  assert.equal(record.title, title);
  assert.equal(record.kind, 'question');
});

test('keeps kind only for blocked and only for known kinds', () => {
  assert.equal(parseAgentStatusPayload('state=working:kind=permission').kind, undefined);
  assert.equal(parseAgentStatusPayload('state=blocked:kind=bogus').kind, undefined);
  assert.equal(parseAgentStatusPayload('state=blocked:kind=auth').kind, 'auth');
});

test('validates progress range and integer form', () => {
  assert.equal(parseAgentStatusPayload('state=working:progress=0').progress, 0);
  assert.equal(parseAgentStatusPayload('state=working:progress=100').progress, 100);
  assert.equal(parseAgentStatusPayload('state=working:progress=101').progress, undefined);
  assert.equal(parseAgentStatusPayload('state=working:progress=-1').progress, undefined);
  assert.equal(parseAgentStatusPayload('state=working:progress=abc').progress, undefined);
  // progress is only meaningful for working/blocked
  assert.equal(parseAgentStatusPayload('state=idle:progress=50').progress, undefined);
});

test('sanitizes sub-record id and ignores unknown keys', () => {
  const record = parseAgentStatusPayload('state=working:id=a b/c:foo=bar');
  assert.equal(record.id, 'a-b-c');
  assert.equal(record.foo, undefined);
});

test('parses clear for root and sub-records', () => {
  assert.deepEqual(parseAgentStatusPayload('state=clear'), { state: 'clear' });
  assert.deepEqual(parseAgentStatusPayload('state=clear:id=build'), { state: 'clear', id: 'build' });
});

test('rejects queries, missing/unknown state, and empty payloads', () => {
  assert.equal(parseAgentStatusPayload('?'), null);
  assert.equal(parseAgentStatusPayload('?:states=idle'), null);
  assert.equal(parseAgentStatusPayload('app=claude-code'), null);
  assert.equal(parseAgentStatusPayload('state=paused'), null);
  assert.equal(parseAgentStatusPayload(''), null);
  assert.equal(parseAgentStatusPayload(null), null);
});

test('drops a malformed base64 field but keeps the usable state', () => {
  const record = parseAgentStatusPayload('state=blocked:kind=permission:msg=!!!not-base64!!!');
  assert.equal(record.state, 'blocked');
  assert.equal(record.kind, 'permission');
  assert.equal(record.msg, undefined);
});

// ---------------------------------------------------------------- stream scanner

test('scans a single BEL-terminated sequence', () => {
  assert.deepEqual(collect([osc('state=working:app=claude-code')]), [{ state: 'working', app: 'claude-code' }]);
});

test('scans a single ST-terminated sequence', () => {
  assert.deepEqual(collect([osc('state=done:msg=QWxsIGRvbmU=', 'st')]), [{ state: 'done', msg: 'All done' }]);
});

test('reassembles a sequence split at every possible byte boundary', () => {
  const full = osc('state=blocked:kind=permission:msg=QWxsb3cgZWRpdD8=', 'st');
  for (let split = 0; split <= full.length; split += 1) {
    const records = collect([full.subarray(0, split), full.subarray(split)]);
    assert.deepEqual(records, [{ state: 'blocked', kind: 'permission', msg: 'Allow edit?' }], `split at ${split}`);
  }
});

test('reassembles a sequence fed one byte at a time', () => {
  const full = osc('state=working:progress=7');
  const records = collect([...full].map((b) => Uint8Array.of(b)));
  assert.deepEqual(records, [{ state: 'working', progress: 7 }]);
});

test('scans multiple sequences and ignores surrounding text and other escapes', () => {
  const stream = Uint8Array.from([
    ...enc.encode('hello '),
    ...osc('state=working'),
    ...enc.encode(' plain 7501; text '), // printable lookalike, no ESC
    ...[0x1b, 0x5d, 0x32, 0x3b, ...enc.encode('title'), 0x07], // OSC 2 (title)
    ...[0x1b, 0x5b, 0x33, 0x31, 0x6d], // CSI SGR
    ...osc('state=blocked:kind=auth', 'st'),
    ...enc.encode('tail'),
  ]);
  assert.deepEqual(collect([stream]), [{ state: 'working' }, { state: 'blocked', kind: 'auth' }]);
});

test('no OSC 7501 yields no records (codex graceful fallback)', () => {
  const plain = enc.encode('just some terminal output\r\n$ ls\r\nfile.txt\r\n');
  assert.deepEqual(collect([plain]), []);
  assert.deepEqual(collect([osc('state=working').subarray(0, 4)]), []); // never terminated
});

test('ignores a malformed payload with an embedded non-ST escape', () => {
  // ESC inside the body that is not ST aborts the record; the following real
  // sequence is still picked up.
  const bad = Uint8Array.from([0x1b, 0x5d, ...enc.encode('7501;state=working'), 0x1b, 0x5b, 0x6d]);
  const records = collect([bad, osc('state=done')]);
  assert.deepEqual(records, [{ state: 'done' }]);
});

test('drops an oversized payload and keeps scanning afterwards', () => {
  const huge = osc(`state=working:msg=${'A'.repeat(5000)}`);
  assert.deepEqual(collect([huge, osc('state=error')]), [{ state: 'error' }]);
});

test('drops a payload that is not valid UTF-8', () => {
  const invalid = Uint8Array.from([0x1b, 0x5d, ...enc.encode('7501;state=working:msg='), 0xff, 0xfe, 0x07]);
  assert.deepEqual(collect([invalid, osc('state=idle')]), [{ state: 'idle' }]);
});

test('reset clears a partially buffered sequence', () => {
  const records = [];
  const scanner = createOsc7501Scanner((r) => records.push(r));
  const full = osc('state=working');
  scanner.feed(full.subarray(0, 8)); // partial
  scanner.reset();
  scanner.feed(full.subarray(8)); // remainder of the old sequence, now orphaned
  assert.deepEqual(records, []);
  scanner.feed(osc('state=done'));
  assert.deepEqual(records, [{ state: 'done' }]);
});

test('the scanner never alters the bytes it reads (rendering pass-through)', () => {
  const full = osc('state=blocked:kind=permission');
  const copy = Uint8Array.from(full);
  const scanner = createOsc7501Scanner(() => {});
  scanner.feed(full);
  assert.deepEqual(full, copy);
});

// ---------------------------------------------------------------- record normalization

test('normalizes core record status (bare word and decoded object)', () => {
  assert.deepEqual(normalizeRecordStatus('working'), { state: 'working' });
  assert.deepEqual(normalizeRecordStatus({ state: 'blocked', kind: 'permission', msg: 'Allow edit?' }), {
    state: 'blocked', kind: 'permission', msg: 'Allow edit?',
  });
  assert.deepEqual(normalizeRecordStatus({ state: 'clear' }), { state: 'clear' });
  assert.equal(normalizeRecordStatus(null), null);
  assert.equal(normalizeRecordStatus('paused'), null);
  assert.equal(normalizeRecordStatus({ state: 'paused' }), null);
  assert.equal(normalizeRecordStatus({ kind: 'permission' }), null);
});

// ---------------------------------------------------------------- attention + notifications

test('needsAttention is true only for blocked/error', () => {
  assert.equal(needsAttention({ state: 'blocked', kind: 'permission' }), true);
  assert.equal(needsAttention({ state: 'blocked' }), true);
  assert.equal(needsAttention({ state: 'error' }), true);
  for (const state of ['idle', 'working', 'done']) {
    assert.equal(needsAttention({ state }), false);
  }
  assert.equal(needsAttention(null), false);
});

function storeWithSink() {
  const fired = [];
  const store = createAgentStatusStore({ onAttention: (key, record) => fired.push({ key, record }) });
  return { store, fired };
}

test('blocked / permission / error trigger attention; working / idle / done do not', () => {
  const { store, fired } = storeWithSink();
  store.apply('k1', { state: 'working' });
  store.apply('k2', { state: 'idle' });
  store.apply('k3', { state: 'done' });
  assert.deepEqual(fired, []);
  store.apply('k4', { state: 'blocked', kind: 'permission' });
  store.apply('k5', { state: 'error' });
  store.apply('k6', { state: 'blocked', kind: 'question' });
  assert.deepEqual(fired.map((f) => f.key), ['k4', 'k5', 'k6']);
});

test('no status (no OSC 7501) never fires a false notification', () => {
  const { store, fired } = storeWithSink();
  store.apply('k', null);
  store.apply('k', normalizeRecordStatus(null));
  assert.deepEqual(fired, []);
  assert.equal(store.get('k'), null);
});

test('attention fires once per episode and re-arms after leaving attention', () => {
  const { store, fired } = storeWithSink();
  store.apply('k', { state: 'blocked', kind: 'permission' });
  store.apply('k', { state: 'blocked', kind: 'permission', msg: 'still waiting' });
  assert.equal(fired.length, 1, 'no re-fire while still blocked');
  store.apply('k', { state: 'working' });
  assert.equal(fired.length, 1);
  store.apply('k', { state: 'blocked', kind: 'permission' });
  assert.equal(fired.length, 2, 'a new blocked episode notifies again');
});

test('history replay is silent and settles once (no false notify from stale states)', () => {
  const { store, fired } = storeWithSink();
  // Replayed history: working -> blocked -> working (all stale).
  store.apply('k', { state: 'working' }, { notify: false });
  store.apply('k', { state: 'blocked', kind: 'permission' }, { notify: false });
  store.apply('k', { state: 'working' }, { notify: false });
  store.evaluate('k');
  assert.deepEqual(fired, [], 'settled on working: no notification');

  // Replayed history that settles on blocked: exactly one notification.
  store.apply('j', { state: 'working' }, { notify: false });
  store.apply('j', { state: 'blocked', kind: 'auth' }, { notify: false });
  store.evaluate('j');
  assert.deepEqual(fired.map((f) => f.key), ['j']);
  store.evaluate('j');
  assert.equal(fired.length, 1, 'settling twice does not double-notify');
});

test('clear and remove drop attention state', () => {
  const { store, fired } = storeWithSink();
  store.apply('k', { state: 'error' });
  assert.deepEqual(store.attentionKeys(), ['k']);
  store.apply('k', { state: 'clear' });
  assert.deepEqual(store.attentionKeys(), []);
  assert.equal(store.get('k'), null);
  store.apply('k', { state: 'blocked' });
  store.remove('k');
  assert.deepEqual(store.attentionKeys(), []);
  assert.equal(fired.length, 2);
});

test('equal addresses on different cores stay independent', () => {
  const { store, fired } = storeWithSink();
  const a = JSON.stringify(['alpha', 't1']);
  const b = JSON.stringify(['beta', 't1']);
  store.apply(a, { state: 'blocked', kind: 'permission' });
  store.apply(b, { state: 'working' });
  assert.deepEqual(store.attentionKeys(), [a]);
  assert.deepEqual(fired.map((f) => f.key), [a]);
});

// ---------------------------------------------------------------- end-to-end pipeline

test('stream → store pipeline notifies on a live blocked report, not on working/idle', () => {
  const { store, fired } = storeWithSink();
  const key = JSON.stringify(['default', 't1']);
  const scanner = createOsc7501Scanner((record) => {
    if (!record.id) store.apply(key, record);
  });
  scanner.feed(osc('state=working:app=claude-code'));
  scanner.feed(osc('state=idle'));
  assert.deepEqual(fired, []);
  scanner.feed(osc('state=blocked:kind=permission:msg=QWxsb3cgZWRpdD8=', 'st'));
  assert.deepEqual(fired, [{ key, record: { state: 'blocked', kind: 'permission', msg: 'Allow edit?' } }]);
  assert.equal(store.get(key).msg, 'Allow edit?');
});

test('sub-records (id) do not drive the terminal root state', () => {
  const { store, fired } = storeWithSink();
  const key = JSON.stringify(['default', 't1']);
  const scanner = createOsc7501Scanner((record) => {
    if (!record.id) store.apply(key, record);
  });
  scanner.feed(osc('state=working'));
  scanner.feed(osc('state=blocked:kind=permission:id=build')); // a sub-record
  assert.deepEqual(fired, []);
  assert.equal(store.get(key).state, 'working');
});

// ---------------------------------------------------------------- review round 1 fixes

test('progress requires a full decimal integer (no prefix parse)', () => {
  assert.equal(parseAgentStatusPayload('state=working:progress=42junk').progress, undefined);
  assert.equal(parseAgentStatusPayload('state=working:progress=1.5').progress, undefined);
  assert.equal(parseAgentStatusPayload('state=working:progress=+5').progress, undefined);
  assert.equal(parseAgentStatusPayload('state=working:progress= 5').progress, undefined);
  assert.equal(parseAgentStatusPayload('state=working:progress=42').progress, 42);
});

test('malformed base64 length/padding is rejected identically in Node and browser', () => {
  // "A" and "AB" are not valid padded base64: strict atob throws, lenient Buffer
  // would decode them. Both must now omit the field rather than yield msg:"".
  for (const bad of ['A', 'AB', 'ABC', 'QWxsb3cgZWRpdD8']) {
    const record = parseAgentStatusPayload(`state=blocked:kind=permission:msg=${bad}`);
    assert.equal(record.state, 'blocked');
    assert.equal(record.msg, undefined, `msg=${bad} must be dropped`);
  }
  // Properly padded base64 still decodes.
  assert.equal(parseAgentStatusPayload('state=blocked:msg=QWxsb3cgZWRpdD8=').msg, 'Allow edit?');
});

test('structuredStatusUpdate maps explicit null to clear, absent to skip', () => {
  assert.deepEqual(structuredStatusUpdate(null), { clear: true });
  assert.equal(structuredStatusUpdate(undefined), null);
  assert.deepEqual(structuredStatusUpdate('working'), { record: { state: 'working' } });
  assert.deepEqual(structuredStatusUpdate({ state: 'blocked', kind: 'permission' }), {
    record: { state: 'blocked', kind: 'permission' },
  });
  assert.deepEqual(structuredStatusUpdate({ state: 'clear' }), { record: { state: 'clear' } });
  assert.equal(structuredStatusUpdate({ state: 'paused' }), null);
});

test('structured blocked -> null -> blocked clears attention and re-notifies', () => {
  // Mirrors herdr-core: root state=clear arrives as status:null on the record.
  const { store, fired } = storeWithSink();
  const key = JSON.stringify(['scratch', 't1']);
  const feed = (status) => {
    const update = structuredStatusUpdate(status);
    if (update?.clear) store.apply(key, null);
    else if (update?.record) store.apply(key, update.record);
  };
  feed({ state: 'blocked', kind: 'permission' });
  assert.deepEqual(fired.map((f) => f.record.state), ['blocked']);
  assert.deepEqual(store.attentionKeys(), [key]);

  feed(null); // explicit clear
  assert.equal(store.get(key), null);
  assert.deepEqual(store.attentionKeys(), []);

  feed({ state: 'blocked', kind: 'permission' }); // a new episode must notify again
  assert.deepEqual(fired.map((f) => f.record.state), ['blocked', 'blocked']);
  assert.deepEqual(store.attentionKeys(), [key]);
});

test('absent status (older core) does not clear a stream-derived entry', () => {
  const { store, fired } = storeWithSink();
  const key = JSON.stringify(['scratch', 't1']);
  store.apply(key, { state: 'blocked', kind: 'permission' });
  const update = structuredStatusUpdate(undefined); // property omitted
  assert.equal(update, null);
  // app.js leaves the entry untouched when update is null
  assert.deepEqual(store.attentionKeys(), [key]);
  assert.equal(fired.length, 1);
});
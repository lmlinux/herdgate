/**
 * Agent-status perception for herdgate — OSC 7501 "Program Status Protocol".
 *
 * claude reports its agent state inside the terminal byte stream as OSC 7501:
 *
 *   ESC ] 7501 ; <key=value>[:<key=value>]* ( BEL | ESC \ )
 *
 * keys: state (idle/working/blocked/done/error/clear), app, id, kind
 * (permission/question/auth, blocked only), progress (0..100), and title/msg
 * (base64-encoded UTF-8). herdr-core parses the same sequences and exposes the
 * decoded result on terminal records and `status` events. herdgate perceives
 * both surfaces: the raw stream (immediate, attached views) and the structured
 * records (every terminal, including unattached ones), fuses them per terminal,
 * and decides when a terminal needs human attention.
 *
 * This module is pure logic — no DOM, no herdview, no gateway imports — so it
 * runs unchanged in the browser and in Node unit tests. The stream scanner is a
 * sniffer: it only reads bytes and never alters what the renderer receives.
 */

export const AGENT_STATES = ['idle', 'working', 'blocked', 'done', 'error'];
export const ATTENTION_STATES = ['blocked', 'error'];
export const AGENT_KINDS = ['permission', 'question', 'auth'];

// The emitter caps msg at 2048 bytes and title at 192 bytes before base64, so a
// well-formed payload stays under ~3.2 KB. Anything larger is treated as
// malformed and dropped (bounded memory; mirrors core's "sequence too long").
const MAX_OSC_BODY = 4096;
// Bytes after `ESC ]` (the ESC state consumes the `]` before PREFIX matching).
const OSC_PREFIX = '7501;';

/** Whether an agent record means a human needs to look at this terminal. */
export function needsAttention(record) {
  return !!record && ATTENTION_STATES.includes(record.state);
}

/** Sanitize a sub-record id the way the emitter does (token charset, <=32). */
function sanitizeId(value) {
  const id = String(value).replace(/[^A-Za-z0-9_.+-]/g, '-').slice(0, 32);
  return id.length ? id : undefined;
}

/** Decode a base64 UTF-8 field (msg/title). Returns null when malformed. */
function decodeBase64Utf8(value) {
  if (typeof value !== 'string' || value === '') return null;
  // Validate alphabet AND padded length up front so Node's lenient Buffer and
  // the browser's strict atob agree on what is malformed (e.g. "A", "AB").
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  if (value.length % 4 !== 0) return null;
  let bytes;
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    bytes = Buffer.from(value, 'base64');
  } else if (typeof atob === 'function') {
    try {
      const bin = atob(value);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Parse one OSC 7501 payload (the text between `ESC]7501;` and the terminator)
 * into an agent record, or null when it is not a usable state report.
 * Support queries (`?...`) and unknown/missing states yield null. A malformed
 * msg/title is dropped while the state is kept, so attention still triggers.
 */
export function parseAgentStatusPayload(text) {
  if (typeof text !== 'string' || text === '' || text.startsWith('?')) return null;
  const fields = {};
  for (const pair of text.split(':')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    if (key) fields[key] = pair.slice(eq + 1);
  }
  const state = fields.state;
  if (state === 'clear') {
    const record = { state: 'clear' };
    const id = fields.id ? sanitizeId(fields.id) : undefined;
    if (id) record.id = id;
    return record;
  }
  if (!AGENT_STATES.includes(state)) return null;
  const record = { state };
  if (fields.app) record.app = fields.app.slice(0, 64);
  const id = fields.id ? sanitizeId(fields.id) : undefined;
  if (id) record.id = id;
  if (state === 'blocked' && AGENT_KINDS.includes(fields.kind)) record.kind = fields.kind;
  if ((state === 'working' || state === 'blocked')
    && fields.progress !== undefined && /^[0-9]+$/.test(fields.progress)) {
    const n = Number.parseInt(fields.progress, 10);
    if (n >= 0 && n <= 100) record.progress = n;
  }
  if (fields.title) {
    const title = decodeBase64Utf8(fields.title);
    if (title !== null) record.title = title;
  }
  if (fields.msg) {
    const msg = decodeBase64Utf8(fields.msg);
    if (msg !== null) record.msg = msg;
  }
  return record;
}

/**
 * Incremental OSC 7501 scanner. Feed it raw terminal bytes (any chunking); it
 * calls onRecord for each complete, valid root/sub record. Sequences may split
 * across chunks at any byte; both BEL and ST (ESC \) terminators are accepted.
 * Other escape sequences, printable text, malformed/oversized/unterminated
 * payloads are ignored without disturbing the byte position of the renderer.
 */
export function createOsc7501Scanner(onRecord) {
  const GROUND = 0;
  const ESC = 1;
  const PREFIX = 2;
  const BODY = 3;
  const BODY_ESC = 4;
  let state = GROUND;
  let prefixIdx = 0;
  let body = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function emitBody() {
    let text = null;
    try {
      text = decoder.decode(Uint8Array.from(body));
    } catch {
      text = null; // not escape-code-safe UTF-8 → malformed
    }
    body = [];
    if (text === null) return;
    const record = parseAgentStatusPayload(text);
    if (record) onRecord(record);
  }

  function feed(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < view.length; i += 1) {
      const b = view[i];
      switch (state) {
        case GROUND:
          if (b === 0x1b) state = ESC;
          break;
        case ESC:
          if (b === 0x5d) { state = PREFIX; prefixIdx = 0; } // ']'
          else if (b === 0x1b) state = ESC; // consecutive ESC: latest starts
          else state = GROUND;
          break;
        case PREFIX:
          if (b === OSC_PREFIX.charCodeAt(prefixIdx)) {
            prefixIdx += 1;
            if (prefixIdx === OSC_PREFIX.length) { state = BODY; body = []; }
          } else if (b === 0x1b) {
            state = ESC; // a new sequence begins; matched prefix held no ESC
          } else {
            state = GROUND; // not 7501; matched prefix bytes are ordinary data
          }
          break;
        case BODY:
          if (b === 0x07) { emitBody(); state = GROUND; } // BEL
          else if (b === 0x1b) state = BODY_ESC;
          else {
            body.push(b);
            if (body.length > MAX_OSC_BODY) { body = []; state = GROUND; } // oversized
          }
          break;
        case BODY_ESC:
          if (b === 0x5c) { emitBody(); state = GROUND; } // ST = ESC \
          else if (b === 0x1b) { body = []; state = ESC; } // malformed; new ESC
          else { body = []; state = GROUND; } // malformed; resume ground
          break;
        default:
          state = GROUND;
      }
    }
  }

  function reset() {
    state = GROUND;
    prefixIdx = 0;
    body = [];
  }

  return { feed, reset };
}

/**
 * Normalize the structured `status` herdr-core puts on terminal records/events.
 * Core may send a bare state word ("working") or a decoded object
 * ({state, kind, msg, ...}); msg/title are already plain text here. Returns an
 * agent record in the same shape the stream parser produces, or null.
 */
export function normalizeRecordStatus(status) {
  if (!status) return null;
  if (typeof status === 'string') {
    return AGENT_STATES.includes(status) ? { state: status } : null;
  }
  if (typeof status !== 'object' || typeof status.state !== 'string') return null;
  if (status.state === 'clear') return { state: 'clear' };
  if (!AGENT_STATES.includes(status.state)) return null;
  const record = { state: status.state };
  if (typeof status.app === 'string') record.app = status.app;
  if (status.state === 'blocked' && AGENT_KINDS.includes(status.kind)) record.kind = status.kind;
  if (typeof status.msg === 'string') record.msg = status.msg;
  if (typeof status.title === 'string') record.title = status.title;
  if (Number.isInteger(status.progress) && status.progress >= 0 && status.progress <= 100) {
    record.progress = status.progress;
  }
  return record;
}

/**
 * Decide how a structured terminal `status` updates the fused store. herdr-core
 * represents a root OSC 7501 `state=clear` as `status: null` on the record, so an
 * explicit null must clear the fused entry (otherwise a previous blocked/error
 * sticks and suppresses later notifications). Returns:
 *   { clear: true }  — explicit null: drop the fused entry
 *   { record }       — a usable state: apply it
 *   null             — leave the entry untouched (property absent on older
 *                      cores, or a value that normalizes to nothing)
 */
export function structuredStatusUpdate(status) {
  if (status === null) return { clear: true };
  if (status === undefined) return null;
  const record = normalizeRecordStatus(status);
  return record ? { record } : null;
}

/**
 * Per-terminal agent state fused from both surfaces, with attention-episode
 * dedup: onAttention fires once when a terminal enters blocked/error, and not
 * again until it leaves and re-enters. History replay is applied with
 * notify:false and settled once via evaluate(), so stale replayed states never
 * produce false notifications.
 */
export function createAgentStatusStore({ onAttention, onChange } = {}) {
  const entries = new Map(); // key -> { record, attentionNotified }

  function get(key) {
    return entries.get(key)?.record || null;
  }

  function evaluate(key) {
    const entry = entries.get(key);
    if (!entry || !entry.record) return;
    if (needsAttention(entry.record)) {
      if (!entry.attentionNotified) {
        entry.attentionNotified = true;
        onAttention?.(key, entry.record);
      }
    } else {
      entry.attentionNotified = false;
    }
  }

  function apply(key, record, { notify = true } = {}) {
    let entry = entries.get(key);
    if (!entry) {
      entry = { record: null, attentionNotified: false };
      entries.set(key, entry);
    }
    if (!record || record.state === 'clear') {
      entry.record = null;
      entry.attentionNotified = false;
      onChange?.(key, null);
      return;
    }
    entry.record = record;
    onChange?.(key, record);
    if (notify) evaluate(key);
  }

  function remove(key) {
    if (entries.delete(key)) onChange?.(key, null);
  }

  function attentionKeys() {
    const keys = [];
    for (const [key, entry] of entries) {
      if (needsAttention(entry.record)) keys.push(key);
    }
    return keys;
  }

  function keys() {
    return [...entries.keys()];
  }

  return { get, apply, evaluate, remove, attentionKeys, keys };
}
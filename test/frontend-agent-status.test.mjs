import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { TextDecoder } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flush = () => new Promise((resolve) => setImmediate(resolve));

class MockElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName;
    this.id = id;
    this.children = [];
    this.parent = null;
    this.style = {};
    this.className = '';
    this.hidden = false;
    this.title = '';
    this.disabled = false;
    this._textContent = '';
    this.innerHTML = '';
    this.attributes = new Map();
    const classes = new Set();
    this.classList = {
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const enabled = force === undefined ? !classes.has(name) : force;
        if (enabled) classes.add(name);
        else classes.delete(name);
        return enabled;
      },
    };
  }
  set textContent(value) {
    this._textContent = String(value);
    if (value === '') this.children = [];
  }
  get textContent() { return this._textContent; }
  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  appendChild(child) { this.append(child); return child; }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
}

// Regression for review round 1: herdr-core reports a root OSC 7501 `state=clear`
// as `status: null` on the structured terminal record. Driving the real app.js
// structured-update path, blocked -> null -> blocked must clear the attention cue
// and notify again on the second episode (unattached terminals included).
test('structured status null clears attention and a later blocked re-notifies', async () => {
  const ids = [
    'sidebar', 'conn-state', 'term-list', 'term-title', 'term-container',
    'btn-new', 'btn-kill', 'btn-notify',
  ];
  const elements = new Map(ids.map((id) => [id, new MockElement('div', id)]));
  const document = {
    title: 'herdgate',
    body: new MockElement('body'),
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => elements.get(id),
  };
  const connections = [];
  const notes = [];

  function NotificationMock(title, options) {
    notes.push({ title, body: options?.body, tag: options?.tag });
    this.close = () => {};
  }
  NotificationMock.permission = 'granted';
  NotificationMock.requestPermission = async () => 'granted';

  const localStorage = {
    store: {},
    getItem(k) { return k in this.store ? this.store[k] : null; },
    setItem(k, v) { this.store[k] = String(v); },
  };

  class MockConnection {
    constructor({ url }) {
      this.core = new URL(url).searchParams.get('core');
      this.listeners = new Map();
      this.state = 'idle';
      connections.push(this);
    }
    on(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
      return () => this.listeners.get(type)?.delete(listener);
    }
    emit(type, detail) {
      for (const listener of this.listeners.get(type) || []) listener(detail);
    }
    connect() {
      queueMicrotask(() => {
        const terminals = [{ address: 't1', name: 'agent', state: 'live' }];
        this.emit('terminals', { terminals });
        this.state = 'ready';
        this.emit('status', { state: 'ready', attempt: 1 });
        this.emit('ready', { terminals });
      });
      return Promise.resolve(true);
    }
    async rpc() { return {}; }
    destroy() { this.state = 'destroyed'; }
  }

  class MockView {
    constructor(connection) {
      this.connection = connection;
      this.listeners = new Map();
      this.destroyed = false;
    }
    on(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
      return () => this.listeners.get(type)?.delete(listener);
    }
    mount(wrapper) { this.wrapper = wrapper; }
    async attach(address) { this.address = address; return this; }
    focus() {}
    destroy() { this.destroyed = true; }
  }

  const context = vm.createContext({
    window: { __TOKEN__: 'rw-token', focus: () => {} },
    document,
    location: { protocol: 'http:', host: '127.0.0.1:8787' },
    HerdConnection: MockConnection,
    HerdView: MockView,
    Notification: NotificationMock,
    localStorage,
    TextDecoder,
    fetch: async () => ({ ok: true, json: async () => ({ cores: ['scratch'] }) }),
    requestAnimationFrame: (callback) => { callback(); return 1; },
    setInterval: () => 1,
    setTimeout,
    clearTimeout,
    console,
    URL,
    encodeURIComponent,
  });
  let source = await readFile(path.join(root, 'web', 'app.js'), 'utf8');
  source = source.replace("import { HerdConnection, HerdView } from 'herdview';", '');
  source = source.replace("import { debounceViewResize, terminalSize } from './terminal-helpers.js';", '');
  source = source.replace(/import \{[^}]*\} from '\.\/agent-status\.js';/, '');
  context.debounceViewResize = () => {};
  context.terminalSize = () => null;
  const agentSource = (await readFile(path.join(root, 'web', 'agent-status.js'), 'utf8')).replace(/^export /gm, '');
  vm.runInNewContext(`${agentSource}\n;Object.assign(globalThis, { createOsc7501Scanner, createAgentStatusStore, structuredStatusUpdate, needsAttention });`, context);
  await vm.runInNewContext(`(async () => {\n${source}\n})()`, context);
  await flush();
  await flush();

  // Enable notifications (permission already granted in this mock browser).
  await elements.get('btn-notify').onclick();
  assert.equal(elements.get('btn-notify').textContent, 'notify: on');

  const connection = connections[0];
  const row = () => elements.get('term-list').children.find((r) => r.className.includes('term-item'));
  const emitStatus = (status) => {
    connection.emit('terminals', { terminals: [{ address: 't1', name: 'agent', state: 'live', status }] });
  };

  // blocked -> attention cue + one notification
  emitStatus({ state: 'blocked', kind: 'permission', msg: 'Allow edit?' });
  await flush();
  assert.equal(notes.length, 1, 'first blocked notifies');
  assert.match(notes[0].body, /blocked \(permission\): Allow edit\?/);
  assert.equal(document.title, '(1) herdgate');
  assert.ok(row().className.includes('attention'), 'row shows attention cue');

  // explicit status:null (core's state=clear) -> cue cleared, no extra notification
  emitStatus(null);
  await flush();
  assert.equal(document.title, 'herdgate', 'title count cleared');
  assert.ok(!row().className.includes('attention'), 'attention cue removed');
  assert.equal(notes.length, 1, 'clear does not notify');

  // a new blocked episode -> notifies again
  emitStatus({ state: 'blocked', kind: 'permission' });
  await flush();
  assert.equal(notes.length, 2, 'second blocked episode re-notifies after clear');
  assert.equal(document.title, '(1) herdgate');
  assert.ok(row().className.includes('attention'));
});
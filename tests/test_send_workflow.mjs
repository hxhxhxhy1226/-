// 真实模块前端工作流集成回归：覆盖 sendbar / multisend / ops / state / settings / api / dialogs。
// 仅替身化 DOM 与 fetch，不替换真实 sender / putSettings / 状态机；专门验证并发、迟到回执、冲突保护与严格导入。
// 运行：node --test tests/test_send_workflow.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.value = '';
    this.textContent = '';
    this.title = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.files = [];
    this.children = [];
    this.attributes = new Map();
    this.events = new Map();
    this.dataset = {};
    this.style = {};
    this.classes = new Set();
    this.classList = {
      add: (...cls) => { for (const c of cls) this.classes.add(c); },
      remove: (...cls) => { for (const c of cls) this.classes.delete(c); },
      toggle: (cls, force) => {
        const next = force === undefined ? !this.classes.has(cls) : !!force;
        if (next) this.classes.add(cls); else this.classes.delete(cls);
        return next;
      },
      contains: (cls) => this.classes.has(cls),
    };
    this.isConnected = true;
  }
  set className(v) {
    this._className = String(v);
    this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get className() { return this._className || ''; }
  addEventListener(type, fn) {
    if (!this.events.has(type)) this.events.set(type, []);
    this.events.get(type).push(fn);
  }
  fire(type, extra = {}) {
    const event = {
      target: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...extra,
    };
    return Promise.all((this.events.get(type) || []).map((fn) => fn(event)));
  }
  dispatchEvent(ev) { return this.fire(ev.type || 'change', ev); }
  setAttribute(key, value) {
    this.attributes.set(key, String(value));
    if (key === 'id') elements.set(String(value), this);
  }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  removeAttribute(key) { this.attributes.delete(key); }
  replaceChildren(...nodes) { this.children = nodes; }
  append(...nodes) { for (const n of nodes) if (n != null) this.children.push(n); }
  remove() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(node) { return this === node || this.children.some((c) => c instanceof FakeElement && c.contains(node)); }
  focus() { document.activeElement = this; }
  click() { return this.fire('click'); }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire('close'); }
}

const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], new FakeElement()]));
const get = (id) => elements.get(id);
const encRadios = new Map(['hex', 'text', 'base64'].map((v) => {
  const r = new FakeElement('input'); r.value = v; r.checked = v === 'hex'; return [v, r];
}));
const modeRadios = new Map(['single', 'multi', 'file'].map((v) => {
  const r = new FakeElement('input'); r.value = v; r.checked = v === 'single'; return [v, r];
}));

globalThis.Node = FakeElement;
const docEvents = new Map();
globalThis.document = {
  title: '',
  activeElement: null,
  documentElement: new FakeElement('html'),
  body: Object.assign(new FakeElement('body'), { dataset: { view: 'terminal' } }),
  getElementById: get,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => new FakeElement(tag),
  createDocumentFragment: () => new FakeElement('#fragment'),
  addEventListener: (type, fn) => {
    if (!docEvents.has(type)) docEvents.set(type, []);
    docEvents.get(type).push(fn);
  },
  querySelector: (q) => q === 'input[name="send-enc"]:checked'
    ? [...encRadios.values()].find((r) => r.checked)
    : encRadios.get(q.match(/value="([^"]+)"/)?.[1]),
  querySelectorAll: (q) => q === 'dialog' ? [get('dlg-confirm'), get('dlg-channel')]
    : q === 'input[name="send-mode"]' ? [...modeRadios.values()]
      : q === 'input[name="send-enc"]' ? [...encRadios.values()] : [],
};
const fireDocKeydown = (extra) => {
  const ev = {
    key: '', code: '', keyCode: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    repeat: false, isComposing: false, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...extra,
  };
  for (const fn of docEvents.get('keydown') || []) fn(ev);
  return ev;
};

const frames = [];
globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
const flushFrames = () => { while (frames.length) frames.shift()(); };

const sStore = new Map();
globalThis.sessionStorage = {
  getItem: (k) => sStore.get(k) ?? null,
  setItem: (k, v) => sStore.set(k, v),
  removeItem: (k) => sStore.delete(k),
};
const lStore = new Map();
globalThis.localStorage = {
  getItem: (k) => lStore.get(k) ?? null,
  setItem: (k, v) => lStore.set(k, v),
  removeItem: (k) => lStore.delete(k),
};

const mod = (n) => new URL(`../web/${n}.js`, import.meta.url);
const state = await import(mod('state'));
const { S, on, emit, select, applySnapshot, applyEvent, setSync } = state;
const { useSession } = await import(mod('api'));
const ops = await import(mod('ops'));
const { initDialogs } = await import(mod('dialogs'));
const sendbar = await import(mod('sendbar'));
const multisend = await import(mod('multisend'));
const settings = await import(mod('settings'));

// Mock fetch router installed once and reconfigured per test.
let fetchHandler = () => { throw new Error('unexpected fetch'); };
globalThis.fetch = (url, init) => fetchHandler(url, init);
const httpJson = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(data),
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function makeMultiConfig(slot0Data, extra = {}) {
  const page = Array.from({ length: 10 }, () => ({ enabled: false, name: '', data: '' }));
  if (slot0Data !== undefined) page[0] = { enabled: true, name: 'S0', data: slot0Data };
  return {
    hexMode: true,
    appendNewline: false,
    appendChecksum: false,
    numpadShortcut: false,
    periodMs: 1000,
    activePage: 0,
    pages: [page],
    ...extra,
  };
}

function makeSnapshot({
  instanceId = 'inst-1',
  projectId = 'proj-1',
  projectName = 'Demo',
  projectGeneration = '0',
  projectRevision = '1',
  multiSend = undefined,
  channels = [
    { id: 'ch-1', displayName: 'TCP-1', type: 'tcpClient', settings: { host: '127.0.0.1', port: 5001 } },
    { id: 'ch-2', displayName: 'TCP-2', type: 'tcpClient', settings: { host: '127.0.0.1', port: 5002 } },
  ],
  runtimes = null,
  operations = [],
} = {}) {
  const project = {
    schemaVersion: 1,
    projectId,
    projectName,
    channels,
    presets: [{ id: 'pre-1', name: 'P1', channelId: 'ch-1', encoding: 'hex', data: 'AA 55' }],
    savedFilters: [],
    parsers: [],
    uiState: { selectedChannelId: channels[0]?.id || null },
  };
  if (multiSend !== undefined) project.multiSend = multiSend;
  return {
    instanceId,
    eventId: '1',
    projectGeneration,
    projectRevision,
    savedRevision: null,
    dirty: false,
    projectFile: null,
    project,
    channels: runtimes || channels.map((c) => ({
      id: c.id,
      state: 'running',
      stateReason: null,
      endpoint: null,
      modemLines: null,
      peers: [],
      modbusBusy: false,
      counters: { rxBytes: '0', txBytes: '0', rxEvents: '0', txEvents: '0' },
    })),
    operations,
    capabilities: { rawSend: { tcpClient: true, tcpServer: true, udp: true, serial: true, rtt: true } },
    limits: { maxSendBytes: 65536, maxUdpDatagramBytes: 65507, maxJsonBodyBytes: 1048576 },
    server: { name: 'LinkScope', version: '0.7.0' },
    session: { expiresAtUs: String((Date.now() + 3600_000) * 1000) },
    serverTimeUs: String(Date.now() * 1000),
  };
}

let genSeq = 100;
function resetEnv(opts = {}) {
  ops.abandonAll();
  sendbar.stopSingleLoop();
  multisend.stopMultiSend();
  document.body.classList.remove('drawer-open');
  document.body.dataset.view = 'terminal';
  document.activeElement = null;
  get('dlg-confirm').open = false;
  get('dlg-channel').open = false;
  get('send-newline').value = '';
  get('send-checksum').value = '';
  get('send-cs-skip').value = '0';
  get('send-loop-ms').value = '100';
  get('send-data').value = 'AA 55';
  for (const [k, r] of encRadios) r.checked = k === 'hex';
  const instanceId = opts.instanceId || 'inst-1';
  useSession({ token: 'wf-token', instanceId });
  S.sync = 'ready';
  const snap = makeSnapshot({ projectGeneration: String(++genSeq), instanceId, ...opts });
  applySnapshot(snap);
  flushFrames();
  return snap;
}

// Initialize modules once on a baseline snapshot.
useSession({ token: 'wf-token', instanceId: 'inst-1' });
S.sync = 'ready';
applySnapshot(makeSnapshot({ projectGeneration: '0' }));
initDialogs();
sendbar.initSendbar();
multisend.initMultiSend();
settings.initSettings();
flushFrames();

// ============================================================================
// Section 4.1: Deferred POST 202 vs snapshot/generation/instance/same-epoch gap
// ============================================================================

await test('4.1a deferred POST 202 across same-instance new projectGeneration installs no waiter and cannot block/release new sends', async () => {
  const snap1 = resetEnv({ instanceId: 'inst-A', projectGeneration: '10' });
  const posts = [];
  fetchHandler = (url, init) => {
    const d = deferred();
    posts.push({ url, method: init.method, d });
    return d.promise;
  };

  const p1 = sendbar.sendRawBytes(new Uint8Array([0xaa, 0x55]), { wait: true });
  assert.equal(posts.length, 1);
  // While POST #1 is in flight, same-instance snapshot arrives with new projectGeneration (11).
  applySnapshot(makeSnapshot({ instanceId: 'inst-A', projectId: snap1.project.projectId, projectGeneration: '11' }));
  flushFrames();

  // New project must NOT be blocked by the stale in-flight POST #1.
  const p2 = sendbar.sendRawBytes(new Uint8Array([0x01, 0x02]), { wait: true });
  assert.equal(posts.length, 2, 'new project should immediately submit POST #2');

  // Now delayed POST #1 returns 202 for an operation that ended in old context.
  posts[0].d.resolve(httpJson({ operation: { id: 'op-old-gen', kind: 'send', state: 'queued', channelId: 'ch-1' } }, 202));
  const r1 = await p1;
  assert.equal(r1.ok, false);
  assert.equal(r1.unknown, true);
  assert.equal(ops.isWaiting('op-old-gen'), false, 'stale 202 must never register a waiter');

  // Old POST #1 returning must NOT have released POST #2's gate!
  const blocked = await sendbar.sendRawBytes(new Uint8Array([0x03]), { wait: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.notSubmitted, true);
  assert.match(blocked.reason, /上一笔发送尚未结束/);
  assert.equal(posts.length, 2);

  // Finish POST #2 cleanly.
  posts[1].d.resolve(httpJson({ operation: { id: 'op-new-gen', kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: 2 } }, 200));
  const r2 = await p2;
  assert.equal(r2.ok, true);
  flushFrames();
  assert.match(get('send-result').textContent, /本地已写 2 字节/);
});

await test('4.1b deferred POST 202 across instance restart installs no waiter and does not clobber new instance', async () => {
  resetEnv({ instanceId: 'inst-old', projectGeneration: '1' });
  const posts = [];
  fetchHandler = (url, init) => {
    const d = deferred();
    posts.push({ url, method: init.method, d });
    return d.promise;
  };

  const p1 = sendbar.sendRawBytes(new Uint8Array([0x11]), { wait: true });
  assert.equal(posts.length, 1);

  // Backend restarted with new instanceId.
  useSession({ token: 'wf-token-2', instanceId: 'inst-new' });
  applySnapshot(makeSnapshot({ instanceId: 'inst-new', projectGeneration: '0' }));
  flushFrames();

  // Release old 202 with an op id that the new instance might reuse.
  posts[0].d.resolve(httpJson({ operation: { id: 'op-1', kind: 'send', state: 'queued', channelId: 'ch-1' } }, 202));
  const r1 = await p1;
  assert.equal(r1.ok, false);
  assert.equal(r1.unknown, true);
  assert.equal(ops.isWaiting('op-1'), false);

  // New instance can immediately send with op-1 without collision.
  const p2 = sendbar.sendRawBytes(new Uint8Array([0x22, 0x33]), { wait: true });
  assert.equal(posts.length, 2);
  posts[1].d.resolve(httpJson({ operation: { id: 'op-1', kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: 2 } }, 200));
  const r2 = await p2;
  assert.equal(r2.ok, true);
});

await test('4.1c same-epoch snapshot during deferred POST triggers read-only GET reconcile and retries GET only on transient failure', async () => {
  resetEnv({ instanceId: 'inst-gap', projectGeneration: '20' });
  const postDeferred = deferred();
  let postCount = 0;
  let getCount = 0;
  const origSetTimeout = globalThis.setTimeout;
  // Speed up ops.js 2000 ms retry timer deterministically in this test only.
  globalThis.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 2000 ? 15 : ms, ...args);
  fetchHandler = async (url, init) => {
    if (init.method === 'POST' && url.includes('/send')) {
      postCount++;
      return postDeferred.promise;
    }
    if (init.method === 'GET' && url === '/api/v1/operations/op-gap-1') {
      getCount++;
      if (getCount === 1) return httpJson({ error: { code: 'internal', message: '暂时失败' } }, 500);
      return httpJson({ operation: { id: 'op-gap-1', kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: 3 } }, 200);
    }
    throw new Error(`unexpected ${init.method} ${url}`);
  };
  try {
    const sendPromise = sendbar.sendRawBytes(new Uint8Array([1, 2, 3]), { wait: true });
    assert.equal(postCount, 1);

    // Same-epoch SSE gap -> snapshot arrives WITHOUT op-gap-1 (already finished during gap).
    applySnapshot(makeSnapshot({ instanceId: 'inst-gap', projectGeneration: '20', operations: [] }));
    await ops.reconcile(false);

    // Delayed POST 202 now returns! snapshotSerial changed, so sendbar must trigger reconcile(false).
    postDeferred.resolve(httpJson({ operation: { id: 'op-gap-1', kind: 'send', state: 'queued', channelId: 'ch-1' } }, 202));
    const res = await sendPromise;
    assert.equal(res.ok, true);
    assert.equal(res.op.bytesWritten, 3);
    assert.equal(postCount, 1, 'POST must never be retried');
    assert.equal(getCount, 2, 'transient GET error must retry read-only GET only');
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // Also test 404 eviction during same-epoch gap -> unknown, gate released cleanly.
  const post404 = deferred();
  let post404Count = 0;
  fetchHandler = async (url, init) => {
    if (init.method === 'POST') { post404Count++; return post404.promise; }
    if (init.method === 'GET' && url === '/api/v1/operations/op-evicted') return httpJson({ error: { code: 'not_found', message: '不存在' } }, 404);
    throw new Error(`unexpected ${init.method} ${url}`);
  };
  const pEvicted = sendbar.sendRawBytes(new Uint8Array([9]), { wait: true });
  applySnapshot(makeSnapshot({ instanceId: 'inst-gap', projectGeneration: '20', operations: [] }));
  post404.resolve(httpJson({ operation: { id: 'op-evicted', kind: 'send', state: 'queued', channelId: 'ch-1' } }, 202));
  const rEvicted = await pEvicted;
  assert.equal(rEvicted.ok, false);
  assert.equal(rEvicted.unknown, true);
  assert.equal(post404Count, 1);
  // Gate is released so a subsequent send is allowed immediately.
  fetchHandler = async () => httpJson({ operation: { id: 'op-after', kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: 1 } }, 200);
  const rAfter = await sendbar.sendRawBytes(new Uint8Array([7]), { wait: true });
  assert.equal(rAfter.ok, true);
});

// ============================================================================
// Section 4.2: Queued multi PUT blocked when external project.updated arrives
// ============================================================================

await test('4.2 queued multi PUT behind rename does NOT overwrite external CC and preserves local BB draft', async () => {
  const cfgAA = makeMultiConfig('AA');
  const cfgCC = makeMultiConfig('CC');
  resetEnv({ projectRevision: '9', multiSend: cfgAA });

  const renameDeferred = deferred();
  const puts = [];
  fetchHandler = (url, init) => {
    const body = JSON.parse(init.body);
    puts.push({ url, method: init.method, body });
    if (body.projectName) return renameDeferred.promise;
    throw new Error('multi PUT must not be issued after external conflict!');
  };

  // 1) Rename PUT occupies the settings queue.
  const renamePromise = ops.putSettings({ projectName: 'Renamed' });
  try {
    await tick(0);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].body.expectedRevision, '9');

    // 2) User edits local multiSend to BB and queues flushMultiSendSync().
    get('ms-data-0').value = 'BB';
    await get('ms-data-0').fire('input');
    const flushPromise = multisend.flushMultiSendSync(false);

    // 3) Before rename returns, external SSE project.updated(rev=11) changes multiSend to CC.
    const extSnap = makeSnapshot({ projectRevision: '11', multiSend: cfgCC });
    applyEvent({
      type: 'project.updated', cause: 'settings', projectRevision: '11',
      savedRevision: null, dirty: true, projectFile: null,
      project: extSnap.project, channels: extSnap.channels,
    });
    flushFrames();
    assert.match(get('ms-note').textContent, /本地草稿已保留/);
    assert.equal(get('ms-use-project').hidden, false);

    // 4) Rename HTTP ack arrives with rev 10 -> queued multi PUT guard must reject without HTTP call.
    renameDeferred.resolve(httpJson({ projectRevision: '10' }, 200));
    await renamePromise;
    const flushed = await flushPromise;
    flushFrames();

    assert.equal(flushed, false);
    assert.equal(puts.length, 1, 'no multi PUT may be sent over external CC');
    assert.equal(get('ms-use-project').hidden, false);
    assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, 'BB');
  } finally {
    renameDeferred.resolve(httpJson({ projectRevision: '10' }, 200));
    await ops.drainSettings();
  }
});

// ============================================================================
// Section 4.3: In-flight multi PUT old ACK vs external conflict & follow-up SSE
// ============================================================================

await test('4.3 late multi PUT ACK after SSE BB -> SSE CC cannot report synced or drop BB on later rename SSE', async () => {
  const cfgAA = makeMultiConfig('AA');
  const cfgBB = makeMultiConfig('BB');
  const cfgCC = makeMultiConfig('CC');
  resetEnv({ projectRevision: '9', multiSend: cfgAA });

  const bbPutDeferred = deferred();
  const puts = [];
  fetchHandler = (url, init) => {
    const body = JSON.parse(init.body);
    puts.push({ url, method: init.method, body });
    if (puts.length === 1) return bbPutDeferred.promise;
    return Promise.resolve(httpJson({ projectRevision: '13' }, 200));
  };

  try {
    // 1) Local edit BB + start PUT #1 (expectedRevision 9).
    get('ms-data-0').value = 'BB';
    await get('ms-data-0').fire('input');
    const flushPromise = multisend.flushMultiSendSync(false);
    await tick(0);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].body.expectedRevision, '9');

    // 2) SSE rev 10 confirms BB (advancing syncedSeq).
    const snap10 = makeSnapshot({ projectRevision: '10', multiSend: cfgBB });
    applyEvent({
      type: 'project.updated', cause: 'settings', projectRevision: '10',
      savedRevision: null, dirty: true, projectFile: null,
      project: snap10.project, channels: snap10.channels,
    });

    // 3) External SSE rev 11 changes multiSend to CC -> conflict, BB draft kept, syncBlocked set.
    const snap11 = makeSnapshot({ projectRevision: '11', multiSend: cfgCC });
    applyEvent({
      type: 'project.updated', cause: 'settings', projectRevision: '11',
      savedRevision: null, dirty: true, projectFile: null,
      project: snap11.project, channels: snap11.channels,
    });
    flushFrames();
    assert.match(get('ms-note').textContent, /工程条目已改变；本地草稿已保留/);

    // 4) Delayed HTTP ACK for BB PUT returns rev 10!
    bbPutDeferred.resolve(httpJson({ projectRevision: '10' }, 200));
    const flushRes = await flushPromise;
    flushFrames();
    assert.equal(flushRes, false, 'delayed ACK after external CC must return false');
    assert.doesNotMatch(get('ms-note').textContent, /已同步多条发送条目/);
    assert.match(get('ms-note').textContent, /本地草稿已保留/);
    assert.equal(get('ms-use-project').hidden, false);

    // 5) Subsequent rename-only SSE rev 12 (carrying CC) must NOT overwrite preserved BB draft!
    const snap12 = makeSnapshot({ projectName: 'OtherName', projectRevision: '12', multiSend: cfgCC });
    applyEvent({
      type: 'project.updated', cause: 'settings', projectRevision: '12',
      savedRevision: null, dirty: true, projectFile: null,
      project: snap12.project, channels: snap12.channels,
    });
    flushFrames();
    assert.match(get('ms-note').textContent, /本地草稿已保留/);
    assert.equal(puts.length, 1, 'no automatic PUT retry allowed');
    assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, 'BB');

    // 6) Explicit sync -> user cancels confirmation -> still BB, still blocked, no PUT.
    const cancelSync = multisend.flushMultiSendSync(true);
    await tick(0);
    assert.equal(get('dlg-confirm').open, true);
    get('dlg-confirm').close(); // cancels dialog
    assert.equal(await cancelSync, false);
    assert.equal(puts.length, 1);
    assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, 'BB');

    // 7) Explicit sync -> user confirms overwrite -> MUST actually send PUT with rev 12 even though old syncedSeq == localEditSeq!
    const confirmSync = multisend.flushMultiSendSync(true);
    await tick(0);
    assert.equal(get('dlg-confirm').open, true);
    await get('confirm-ok').fire('click');
    assert.equal(await confirmSync, true);
    flushFrames();
    assert.equal(puts.length, 2, 'confirmed overwrite must actually send PUT');
    assert.equal(puts[1].body.expectedRevision, '12');
    assert.equal(puts[1].body.multiSend.pages[0][0].data, 'BB');
    assert.match(get('ms-note').textContent, /已同步多条发送条目/);
    assert.equal(get('ms-use-project').hidden, true);
  } finally {
    bbPutDeferred.resolve(httpJson({ projectRevision: '10' }, 200));
    await ops.drainSettings();
  }
});

await test('4.3b conflict -> adopt project entries ("使用工程条目") replaces draft cleanly', async () => {
  const cfgAA = makeMultiConfig('AA');
  const cfgCC = makeMultiConfig('CC');
  resetEnv({ projectRevision: '5', multiSend: cfgAA });
  get('ms-data-0').value = 'BB';
  await get('ms-data-0').fire('input');
  const snap6 = makeSnapshot({ projectRevision: '6', multiSend: cfgCC });
  applyEvent({
    type: 'project.updated', cause: 'settings', projectRevision: '6',
    savedRevision: null, dirty: true, projectFile: null,
    project: snap6.project, channels: snap6.channels,
  });
  flushFrames();
  assert.equal(get('ms-use-project').hidden, false);
  await get('ms-use-project').fire('click');
  flushFrames();
  assert.equal(get('ms-use-project').hidden, true);
  assert.match(get('ms-note').textContent, /已使用工程条目/);
  assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, 'CC');
});

// ============================================================================
// Sender exclusivity, stop semantics, error/count strictness, single-loop stops
// ============================================================================

await test('exclusive owner blocks manual sends during delay, rejects second task, and stop awaits accepted 202 without next send', async () => {
  resetEnv();
  const task1 = sendbar.createSendTask('multi');
  assert.equal(task1.active, true);

  // Manual send during task ownership / delay is blocked without hitting fetch.
  let fetchCalls = 0;
  fetchHandler = () => { fetchCalls++; return Promise.resolve(httpJson({}, 200)); };
  const manual = await sendbar.sendRawBytes(new Uint8Array([1]));
  assert.equal(manual.ok, false);
  assert.equal(manual.notSubmitted, true);
  assert.match(manual.reason, /自动发送任务进行中/);
  assert.equal(fetchCalls, 0);

  // Second automation task is rejected with object {active:false, reason}, not null or throw.
  const task2 = sendbar.createSendTask('file');
  assert.equal(task2.active, false);
  assert.equal(typeof task2.reason, 'string');
  assert.ok(task2.reason.length > 0);
  task1.stop();

  // Single loop stop during an accepted 202 awaits terminal op and never submits another POST.
  let sendCount = 0;
  fetchHandler = async () => {
    sendCount++;
    return httpJson({ operation: { id: `op-loop-${sendCount}`, kind: 'send', state: 'queued', channelId: 'ch-1' } }, 202);
  };
  get('send-data').value = 'AA 55';
  get('send-loop-ms').value = '15';
  get('send-loop-chk').checked = true;
  await get('send-loop-chk').fire('change');
  await tick(5);
  assert.equal(sendCount, 1);

  // Stop loop while op-loop-1 is still queued (202): posting gate must stay held until op-loop-1 terminates.
  sendbar.stopSingleLoop();
  const duringAccepted = await sendbar.sendRawBytes(new Uint8Array([0x99]));
  assert.equal(duringAccepted.ok, false);
  assert.match(duringAccepted.reason, /上一笔发送尚未结束/);

  // Deliver terminal op-loop-1 -> gate releases, loop MUST NOT fire a second POST.
  applyEvent({
    type: 'operation',
    operation: { id: 'op-loop-1', kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: 2 },
  });
  await tick(40);
  assert.equal(sendCount, 1, 'stopped loop must not send a second command after accepted 202 finishes');
});

await test('sendRawBytes classifies HTTP reject, network unknown, missing op, null/invalid/partial counts with zero retries', async () => {
  resetEnv();
  const cases = [
    { name: 'HTTP 400 explicit reject', resp: () => httpJson({ error: { code: 'bad_request', message: '非法请求' } }, 400), notSubmitted: true, unknown: false },
    { name: 'HTTP 500 unknown', resp: () => httpJson({ error: { code: 'internal', message: '内部错误' } }, 500), notSubmitted: false, unknown: true },
    { name: 'network throw unknown', resp: () => Promise.reject(new Error('offline')), notSubmitted: false, unknown: true },
    { name: 'missing operation', resp: () => httpJson({}, 200), notSubmitted: false, unknown: true },
    { name: 'bytesWritten null', resp: () => httpJson({ operation: { id: 'o-null', kind: 'send', state: 'succeeded', bytesWritten: null } }, 200), notSubmitted: false, unknown: true },
    { name: 'bytesWritten invalid string', resp: () => httpJson({ operation: { id: 'o-str', kind: 'send', state: 'succeeded', bytesWritten: 'abc' } }, 200), notSubmitted: false, unknown: true },
    { name: 'bytesWritten out of range', resp: () => httpJson({ operation: { id: 'o-hi', kind: 'send', state: 'succeeded', bytesWritten: 99 } }, 200), notSubmitted: false, unknown: true },
    { name: 'partial write', resp: () => httpJson({ operation: { id: 'o-part', kind: 'send', state: 'succeeded', bytesWritten: 1 } }, 200), notSubmitted: false, unknown: false },
  ];
  for (const tc of cases) {
    let calls = 0;
    fetchHandler = () => { calls++; return Promise.resolve(tc.resp()); };
    const r = await sendbar.sendRawBytes(new Uint8Array([1, 2, 3]), { wait: true });
    assert.equal(r.ok, false, tc.name);
    assert.equal(r.notSubmitted, tc.notSubmitted, `${tc.name} notSubmitted`);
    assert.equal(r.unknown, tc.unknown, `${tc.name} unknown`);
    assert.equal(calls, 1, `${tc.name} must never retry POST`);
  }
});

await test('single-loop stops on input/interval/history/frameOpts/selection/sync/load changes', async () => {
  const startAndCheckStop = async (trigger) => {
    resetEnv();
    let count = 0;
    fetchHandler = async () => {
      count++;
      return httpJson({ operation: { id: `sl-${count}-${Date.now()}`, kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: 2 } }, 200);
    };
    get('send-data').value = 'AA 55';
    get('send-loop-ms').value = '500';
    get('send-loop-chk').checked = true;
    await get('send-loop-chk').fire('change');
    await tick(10);
    flushFrames();
    assert.equal(get('send-loop-chk').checked, true);
    await trigger();
    await tick(10);
    flushFrames();
    assert.equal(get('send-loop-chk').checked, false);
  };

  await startAndCheckStop(() => get('send-data').fire('input'));
  await startAndCheckStop(() => get('send-loop-ms').fire('input'));
  await startAndCheckStop(() => { get('send-newline').value = 'lf'; return get('send-newline').fire('change'); });
  await startAndCheckStop(() => select('ch-2'));
  await startAndCheckStop(() => { setSync('syncing'); });
  await startAndCheckStop(() => applySnapshot(makeSnapshot({ projectGeneration: String(++genSeq) })));
});

// ============================================================================
// Multi-send execution: freeze edits, pre-validate all, old result/finally isolation, sendBusy fingerprint
// ============================================================================

await test('multi-send pre-validates full queue before sending first slot, freezes edits while running, and isolates stale results', async () => {
  const cfg = makeMultiConfig('AA 55');
  cfg.pages[0][1] = { enabled: true, name: 'Bad', data: 'ZZ' }; // invalid hex in slot 1
  resetEnv({ multiSend: cfg });

  let sendCalls = 0;
  fetchHandler = async () => { sendCalls++; return httpJson({ operation: { id: 'ms-1', kind: 'send', state: 'succeeded', bytesWritten: 2 } }, 200); };
  await get('ms-once').fire('click');
  assert.equal(sendCalls, 0, 'invalid second slot must prevent first slot from being sent');
  assert.match(get('ms-note').textContent, /槽位 1 不可发送/);

  // Fix slot 1 and test running freeze + frameOpts stop + stale manual result across epoch change.
  const d1 = deferred();
  fetchHandler = async (url) => {
    if (url.includes('/send')) { sendCalls++; return d1.promise; }
    return httpJson({ projectRevision: '2' }, 200);
  };
  const cfgValid = makeMultiConfig('AA 55');
  cfgValid.pages[0][1] = { enabled: true, name: 'S1', data: '01 02' };
  resetEnv({ multiSend: cfgValid });

  const runPromise = get('ms-once').fire('click');
  await tick(5);
  flushFrames();
  assert.equal(get('ms-data-0').disabled, true, 'slot inputs must be disabled while running');
  assert.equal(get('ms-add').disabled, true, 'paging controls must be disabled while running');

  // Changing frame options stops running multi-send task.
  get('send-newline').value = 'crlf';
  await get('send-newline').fire('change');
  d1.resolve(httpJson({ operation: { id: 'ms-stop-1', kind: 'send', state: 'succeeded', bytesWritten: 2 } }, 200));
  await runPromise;
  flushFrames();
  assert.equal(sendCalls, 1, 'stopping via frameOpts must not send slot 1');

  // Manual multi-slot stale result cannot overwrite new project's note.
  const dManual = deferred();
  fetchHandler = () => dManual.promise;
  const manualP = multisend.sendMultiSlot(0);
  await tick(0);
  applySnapshot(makeSnapshot({ projectGeneration: String(++genSeq), multiSend: makeMultiConfig('CC') }));
  flushFrames();
  get('ms-note').textContent = '新工程保留文案';
  dManual.resolve(httpJson({ operation: { id: 'ms-manual-old', kind: 'send', state: 'succeeded', bytesWritten: 2 } }, 200));
  await manualP;
  flushFrames();
  assert.equal(get('ms-note').textContent, '新工程保留文案');
});

await test('sendBusy does not rebuild quick-slot list when slots and options are unchanged', async () => {
  resetEnv({ multiSend: makeMultiConfig('AA 55') });
  flushFrames();
  let slotEvents = 0;
  on('multiSendSlots', () => { slotEvents++; });
  emit('sendBusy', true);
  flushFrames();
  emit('sendBusy', false);
  flushFrames();
  assert.equal(slotEvents, 0, 'sendBusy alone must not re-emit multiSendSlots');
});

// ============================================================================
// Settings queue, HTTP confirmation monotonicity, save-before-debounce, explicit clean sync
// ============================================================================

await test('settings queue advances expectedRevision, ignores stale SSE, and save flushes multiSend before saving or aborts on conflict', async () => {
  resetEnv({ projectRevision: '1', multiSend: makeMultiConfig('AA') });
  const calls = [];
  let rev = 1;
  fetchHandler = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: init.method, url, body });
    if (url === '/api/v1/projects/settings') {
      rev++;
      return httpJson({ projectRevision: String(rev) }, 200);
    }
    if (url === '/api/v1/projects/save') {
      return httpJson({ operation: { id: 'save-1', kind: 'projectSave', state: 'succeeded', result: { projectFile: { name: 'demo.json' } } } }, 200);
    }
    throw new Error(`unexpected ${url}`);
  };

  // Explicit sync when already clean still prints success confirmation without unnecessary PUT.
  assert.equal(await multisend.flushMultiSendSync(true), true);
  assert.equal(calls.length, 0);
  assert.match(get('ms-note').textContent, /已同步多条发送条目/);

  // Edit multiSend (within 400ms debounce) and immediately click Save -> must PUT multiSend BEFORE POST /projects/save!
  get('ms-data-0').value = 'DE AD';
  await get('ms-data-0').fire('input');
  await get('set-save').fire('click');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/v1/projects/settings');
  assert.equal(calls[0].body.expectedRevision, '1');
  assert.equal(calls[1].url, '/api/v1/projects/save');
  assert.equal(calls[1].body.expectedRevision, '2');

  // Older SSE rev 1 arriving after rev 2 confirmation must NOT regress S.project.multiSend.
  const staleSnap = makeSnapshot({ projectRevision: '1', multiSend: makeMultiConfig('AA') });
  applyEvent({
    type: 'project.updated', cause: 'settings', projectRevision: '1',
    savedRevision: null, dirty: true, projectFile: null,
    project: staleSnap.project, channels: staleSnap.channels,
  });
  assert.equal(S.project.multiSend.pages[0][0].data, 'DE AD');

  // If multiSend sync is blocked on conflict, Save must abort without calling /projects/save!
  get('ms-data-0').value = 'BE EF';
  await get('ms-data-0').fire('input');
  const extSnap = makeSnapshot({ projectRevision: '5', multiSend: makeMultiConfig('99') });
  applyEvent({
    type: 'project.updated', cause: 'settings', projectRevision: '5',
    savedRevision: null, dirty: true, projectFile: null,
    project: extSnap.project, channels: extSnap.channels,
  });
  const before = calls.length;
  await get('set-save').fire('click');
  assert.equal(calls.length, before, 'save must not proceed when multiSend draft sync fails');
  assert.match(get('set-file-note').textContent, /未保存/);
});

await test('settings conflict emits read-only settingsConflict event and never retries PUT', async () => {
  resetEnv({ projectRevision: '3' });
  let putCalls = 0;
  let conflicts = 0;
  on('settingsConflict', () => { conflicts++; });
  fetchHandler = async () => {
    putCalls++;
    return httpJson({ error: { code: 'revision_conflict', message: '修订冲突', projectRevision: '4' } }, 409);
  };
  get('ms-data-0').value = 'AA';
  await get('ms-data-0').fire('input');
  const ok = await multisend.flushMultiSendSync(false);
  assert.equal(ok, false);
  assert.equal(putCalls, 1, 'conflict must never auto-retry PUT');
  assert.equal(conflicts, 1, 'conflict must emit settingsConflict for read-only resync');
  assert.match(get('ms-note').textContent, /服务修订 4/);
});

// ============================================================================
// Multi-send JSON import strictness, fatal UTF-8, >1MiB escaped JSON, overlapping reads, sync failure
// ============================================================================

await test('multi-send import enforces wrapper schema, types, nulls, Unicode, 1 MiB escaped JSON, fatal UTF-8 and async isolation', async () => {
  resetEnv({ projectRevision: '1' });

  // Schema & structural rejections.
  assert.ok(multisend.normalizeMultiSend({ schema: 'wrong', multiSend: makeMultiConfig('AA') }).error);
  assert.ok(multisend.normalizeMultiSend({ schema: 'edt.multiSend.v1', multiSend: makeMultiConfig('AA'), extra: 1 }).error);
  assert.ok(multisend.normalizeMultiSend({ pages: [[{ enabled: null, name: '', data: '' }]] }).error);
  assert.ok(multisend.normalizeMultiSend({ pages: [[{ enabled: true, name: null, data: '' }]] }).error);
  assert.ok(multisend.normalizeMultiSend({ pages: [[{ enabled: true, name: '\uD800', data: '' }]] }).error);
  assert.ok(multisend.normalizeMultiSend({ pages: [[{ enabled: true, name: '😀'.repeat(101), data: '' }]] }).error);
  assert.ok(multisend.normalizeMultiSend({ pages: [[{ enabled: true, name: '', data: 'A'.repeat(65537) }]] }).error);
  // 3 slots x 65536 NUL chars: each slot is <=65536 UTF-8 bytes, but JSON escaping (\u0000 = 6 bytes) exceeds 1 MiB!
  const nulPage = Array.from({ length: 10 }, (_, i) => ({ enabled: false, name: '', data: i < 3 ? '\x00'.repeat(65536) : '' }));
  assert.match(multisend.normalizeMultiSend({ hexMode: false, pages: [nulPage] }).error, /超过 1 MiB/);

  // File import with invalid UTF-8 bytes is rejected (fatal UTF-8 decode, not replacement char).
  const badUtf8File = {
    size: 4,
    arrayBuffer: async () => new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]).buffer,
  };
  get('ms-import').files = [badUtf8File];
  await get('ms-import').fire('change');
  assert.match(get('ms-note').textContent, /导入失败：文件不是有效的 UTF-8 JSON/);

  // File > 2 MiB rejected before reading.
  let readBig = false;
  get('ms-import').files = [{ size: 2 * 1024 * 1024 + 1, arrayBuffer: async () => { readBig = true; return new ArrayBuffer(0); } }];
  await get('ms-import').fire('change');
  assert.equal(readBig, false);
  assert.match(get('ms-note').textContent, /超过 2 MiB/);

  // Two overlapping file reads: slow older read must NOT overwrite newer faster read!
  fetchHandler = async () => httpJson({ projectRevision: '2' }, 200);
  const slowBuf = deferred();
  const slowFile = { size: 100, arrayBuffer: () => slowBuf.promise };
  const fastPayload = JSON.stringify({ schema: 'edt.multiSend.v1', multiSend: makeMultiConfig('FA 57') });
  const fastFile = { size: fastPayload.length, arrayBuffer: async () => new TextEncoder().encode(fastPayload).buffer };

  get('ms-import').files = [slowFile];
  const pSlow = get('ms-import').fire('change');
  get('ms-import').files = [fastFile];
  await get('ms-import').fire('change');
  const slowPayload = JSON.stringify({ schema: 'edt.multiSend.v1', multiSend: makeMultiConfig('51 00') });
  slowBuf.resolve(new TextEncoder().encode(slowPayload).buffer);
  await pSlow;
  assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, 'FA 57');

  // Editing during file read discards the stale import.
  const editBuf = deferred();
  get('ms-import').files = [{ size: 100, arrayBuffer: () => editBuf.promise }];
  const pEdit = get('ms-import').fire('change');
  get('ms-data-0').value = 'EE EE';
  await get('ms-data-0').fire('input');
  editBuf.resolve(new TextEncoder().encode(slowPayload).buffer);
  await pEdit;
  assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, 'EE EE');

  // Sync failure after valid import MUST NOT report "已导入并同步".
  resetEnv({ projectRevision: '1' });
  fetchHandler = async () => httpJson({ error: { code: 'internal', message: '服务忙' } }, 500);
  const okPayload = JSON.stringify({ schema: 'edt.multiSend.v1', multiSend: makeMultiConfig('12 34') });
  get('ms-import').files = [{ size: okPayload.length, arrayBuffer: async () => new TextEncoder().encode(okPayload).buffer }];
  await get('ms-import').fire('change');
  assert.doesNotMatch(get('ms-note').textContent, /已导入并同步/);
  assert.match(get('ms-note').textContent, /尚未同步至工程/);
  assert.equal(JSON.parse(multisend.exportMultiSendJson()).multiSend.pages[0][0].data, '12 34');
});

// ============================================================================
// Section 4.4: Numeric shortcuts & all safety guards
// ============================================================================

await test('4.4 numeric shortcuts reject non-digit navigation/IME/Dead/modifier/modal/drawer keys and allow valid digits & Alt+digit', async () => {
  const cfg = makeMultiConfig('AA 55', { numpadShortcut: true });
  cfg.pages[0][1] = { enabled: true, name: 'S1', data: '11' };
  cfg.pages[0][2] = { enabled: true, name: 'S2', data: '22' };
  cfg.pages[0][3] = { enabled: true, name: 'S3', data: '33' };
  resetEnv({ multiSend: cfg });

  const sentBytes = [];
  fetchHandler = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentBytes.push(Buffer.from(body.data, 'base64').toString('hex').toUpperCase());
    return httpJson({ operation: { id: `kbd-${sentBytes.length}`, kind: 'send', state: 'succeeded', channelId: 'ch-1', bytesWritten: sentBytes.at(-1).length / 2 } }, 200);
  };

  // All blocked non-digit / modifier / modal / drawer / focus cases:
  const blockedEvents = [
    { key: 'End', code: 'Numpad1' },           // NumLock OFF navigation key
    { key: 'Delete', code: 'NumpadDecimal' },
    { key: 'Home', code: 'Numpad7' },
    { key: 'Process', code: 'Digit1' },        // IME Process
    { key: 'Dead', code: 'Digit1' },           // Dead key
    { key: '1', code: 'Digit1', keyCode: 229 },// IME keyCode 229
    { key: '1', code: 'Digit1', repeat: true },
    { key: '1', code: 'Digit1', isComposing: true },
    { key: '1', code: 'Digit1', defaultPrevented: true },
    { key: '1', code: 'Digit1', shiftKey: true },
    { key: '1', code: 'Digit1', ctrlKey: true },
    { key: '1', code: 'Digit1', metaKey: true },
  ];
  for (const ev of blockedEvents) {
    fireDocKeydown(ev);
    await tick(5);
  }
  assert.equal(sentBytes.length, 0, 'blocked keys must not transmit');

  // Open dialog blocks even Alt+digit.
  get('dlg-confirm').open = true;
  fireDocKeydown({ key: '1', code: 'Digit1', altKey: true });
  await tick(5);
  get('dlg-confirm').open = false;

  // Open narrow drawer blocks shortcut.
  document.body.classList.add('drawer-open');
  fireDocKeydown({ key: '1', code: 'Digit1', altKey: true });
  await tick(5);
  document.body.classList.remove('drawer-open');

  // Input focus blocks bare digit, allows Alt+digit.
  const inputNode = new FakeElement('input');
  document.activeElement = inputNode;
  fireDocKeydown({ key: '1', code: 'Digit1' });
  await tick(5);
  assert.equal(sentBytes.length, 0, 'bare digit inside input must not transmit');

  fireDocKeydown({ key: '3', code: 'Digit3', altKey: true });
  await tick(10);
  assert.deepEqual(sentBytes, ['33']);

  // Waveform view blocks bare digit, allows Alt+digit.
  document.activeElement = null;
  document.body.dataset.view = 'waveform';
  fireDocKeydown({ key: '2', code: 'Numpad2' });
  await tick(5);
  assert.equal(sentBytes.length, 1);

  fireDocKeydown({ key: '2', code: 'Numpad2', altKey: true });
  await tick(10);
  assert.deepEqual(sentBytes, ['33', '22']);

  // Terminal view non-input allows both main keyboard digit and Numpad digit (NumLock ON).
  document.body.dataset.view = 'terminal';
  fireDocKeydown({ key: '1', code: 'Digit1' });
  await tick(10);
  fireDocKeydown({ key: '0', code: 'Numpad0' });
  await tick(10);
  assert.deepEqual(sentBytes, ['33', '22', '11', 'AA55']);
});

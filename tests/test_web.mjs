// 纯行为回归：使用最小 DOM 和 fetch 替身检查前端字节规则、目标选择与异步竞态。
// 不替代真实浏览器的布局、键盘操作或真实设备验收。Node 仅用于开发验证，
// 产品运行时不依赖 Node，也不需要 package.json 或第三方测试库。
// 运行：node --test tests/test_web.mjs（已在 Node v24.16.0 验证）。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.value = '';
    this.textContent = '';
    this.children = [];
    this.attributes = new Map();
    this.events = new Map();
    this.dataset = {};
    this.classList = { toggle() {} };
    this.isConnected = true;
  }
  addEventListener(type, fn) {
    if (!this.events.has(type)) this.events.set(type, []);
    this.events.get(type).push(fn);
  }
  fire(type, extra = {}) {
    const event = { target: this, preventDefault() {}, ...extra };
    return Promise.all((this.events.get(type) || []).map((fn) => fn(event)));
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  removeAttribute(key) { this.attributes.delete(key); }
  replaceChildren(...nodes) { this.children = nodes; }
  append(node) {
    if (node.tagName === '#FRAGMENT') this.children.push(...node.children);
    else this.children.push(node);
  }
  insertBefore(node, ref) {
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
  }
  get childElementCount() { return this.children.length; }
  querySelector(selector) { return this.children.find((node) => selector === `.${node.className}`); }
  querySelectorAll() { return []; }
  focus() { document.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire('close'); }
}

const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], new FakeElement()]));
const get = (id) => elements.get(id);
const radios = new Map(['hex', 'text', 'base64'].map((s) => {
  const radio = new FakeElement('input');
  radio.value = s;
  radio.checked = s === 'hex';
  return [s, radio];
}));
const viewRadios = new Map(['auto', 'hex', 'text'].map((value) => {
  const radio = new FakeElement('input');
  radio.value = value;
  radio.checked = value === 'auto';
  return [value, radio];
}));
globalThis.Node = FakeElement;
globalThis.document = {
  activeElement: null,
  getElementById: get,
  createElement: (tag) => new FakeElement(tag),
  createDocumentFragment: () => new FakeElement('#fragment'),
  querySelector: (query) => query === 'input[name="send-enc"]:checked'
    ? [...radios.values()].find((r) => r.checked)
    : radios.get(query.match(/value="([^"]+)"/)?.[1]),
  querySelectorAll: (query) => query === 'dialog' ? [get('dlg-confirm'), get('dlg-channel')]
    : query === 'input[name="term-view"]' ? [...viewRadios.values()]
      : query === 'input[name="send-enc"]' ? [...radios.values()] : [],
};
// Rendering is outside this behavior-only fixture unless a test explicitly flushes frames.
const frames = [];
globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
const flushFrames = () => { while (frames.length) frames.shift()(); };
const stored = new Map();
globalThis.sessionStorage = {
  getItem: (key) => stored.get(key) ?? null,
  setItem: (key, value) => stored.set(key, value),
  removeItem: (key) => stored.delete(key),
};
const moduleUrl = (name) => new URL(`../web/${name}.js`, import.meta.url);
const util = await import(moduleUrl('util'));
const { S, select, emit } = await import(moduleUrl('state'));
const { useSession } = await import(moduleUrl('api'));
const { fillSendbar, initSendbar } = await import(moduleUrl('sendbar'));
const { initModbus } = await import(moduleUrl('modbus'));
const { initDialogs } = await import(moduleUrl('dialogs'));
const { initChannelDialog, openChannelDialog } = await import(moduleUrl('channel-dialog'));
const { initChannels } = await import(moduleUrl('channels'));
const { initTerminal } = await import(moduleUrl('terminal'));
const ops = await import(moduleUrl('ops'));
useSession({ token: 'test-only-token', instanceId: 'test-only-instance' });

S.sync = 'ready';
S.project = { channels: [
  { id: 'a', displayName: 'A', type: 'tcpClient', settings: { host: '127.0.0.1', port: 5001 } },
  { id: 'b', displayName: 'B', type: 'tcpClient', settings: { host: '127.0.0.1', port: 5002 } },
] };
S.selectedChannelId = 'a';
S.capabilities = { modbusRequests: { tcpClient: 'tcp' } };
S.runtimes = new Map(['a', 'b'].map((id) => [id, { state: 'running', peers: [], modbusBusy: false }]));
for (const [id, value] of Object.entries({
  'mb-fc': '3', 'mb-unit': '1', 'mb-addr': '0', 'mb-qty': '2',
  'mb-timeout': '1000', 'mb-maxresp': '', 'mb-value': '10',
})) get(id).value = value;
initModbus();
initDialogs();
initChannelDialog();
initChannels();

const requests = [];
let pending = [];
const response = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
globalThis.fetch = (url, init) => {
  requests.push({ url, init });
  return new Promise((resolve) => pending.push(resolve));
};
const preview = (adu) => ({ preview: { adu, pdu: '03 00 00 00 02', summary: 'test', transactionIdPlaceholder: true } });
const renderedText = (node) => node instanceof FakeElement
  ? [node.textContent, ...node.children.map(renderedText)].join(' ')
  : String(node);

await test('input validation preserves bytes and rejects malformed Hex/Base64', () => {
  const decoded = util.parseHex('00 FF 41\n0D0A').bytes;
  assert.deepEqual([...decoded], [0, 255, 65, 13, 10]);
  assert.ok(util.parseHex('0 FF').error);
  assert.ok(util.parseHex('GG').error);
  assert.ok(util.parseBase64('Af==').error, 'nonzero Base64 padding bits must not be sent');
  assert.deepEqual([...util.parseBase64('AP9B').bytes], [0, 255, 65]);
  assert.equal(util.big('9007199254740993'), 9007199254740993n, 'event IDs retain precision above Number.MAX_SAFE_INTEGER');
  util.textView(decoded);
  assert.deepEqual([...decoded], [0, 255, 65, 13, 10], 'displaying invalid UTF-8 does not alter captured bytes');
});

await test('bound presets select their device; unbound presets retain the current target', () => {
  fillSendbar({ channelId: 'b', encoding: 'text', data: 'hello' });
  assert.equal(S.selectedChannelId, 'b');
  assert.equal(get('send-data').value, 'hello');
  fillSendbar({ encoding: 'hex', data: '00 FF' });
  assert.equal(S.selectedChannelId, 'b');
  assert.equal(requests.length, 0, 'filling a preset never sends a command');
  select('a');
});

await test('editing the Modbus form discards the old in-flight preview', async () => {
  const result = get('mb-preview').fire('click');
  get('mb-addr').value = '1';
  await get('form-mb').fire('input');
  pending.shift()(response(preview('stale')));
  await result;
  assert.equal(get('mb-preview-out').children.length, 0);
});

await test('out-of-order Modbus preview responses keep the latest preview', async () => {
  const older = get('mb-preview').fire('click');
  const latest = get('mb-preview').fire('click');
  const [resolveOlder, resolveLatest] = pending.splice(0);
  resolveLatest(response(preview('latest-adu')));
  await latest;
  assert.match(renderedText(get('mb-preview-out')), /latest-adu/);
  resolveOlder(response(preview('older-adu')));
  await older;
  assert.match(renderedText(get('mb-preview-out')), /latest-adu/);
  assert.doesNotMatch(renderedText(get('mb-preview-out')), /older-adu/);
});

await test('switching channels discards the previous target preview', async () => {
  const result = get('mb-preview').fire('click');
  select('b');
  pending.shift()(response(preview('old-target')));
  await result;
  assert.equal(get('mb-preview-out').children.length, 0);
  select('a');
});

await test('a target edited during write confirmation is not written using the old confirmation', async () => {
  get('mb-fc').value = '6';
  const before = requests.length;
  const result = get('mb-send').fire('click');
  const original = S.project.channels[0];
  S.project.channels[0] = { ...original, settings: { host: '127.0.0.1', port: 5010 } };
  await get('confirm-ok').fire('click');
  await result;
  assert.equal(requests.length, before);
  S.project.channels[0] = original;
});

await test('an old channel-save response preserves the reopened dialog and its new draft', async () => {
  openChannelDialog({ type: 'tcpClient' });
  get('ch-host').value = '127.0.0.1';
  get('ch-tport').value = '5003';
  const result = get('form-channel').fire('submit');
  await get('ch-cancel').fire('click');
  openChannelDialog({ type: 'tcpClient' });
  get('ch-name').value = 'new draft';
  pending.shift()(response({ channel: { id: 'created-old' }, projectRevision: '2' }, 201));
  await result;
  assert.equal(get('dlg-channel').open, true);
  assert.equal(get('ch-name').value, 'new draft');
  assert.equal(S.selectedChannelId, 'a', 'a superseded dialog cannot change the selected target');
  await get('ch-cancel').fire('click');
});

await test('RTT is unified inside Add Channel dialog with type/mode switching and validation', async () => {
  assert.equal(get('btn-add-rtt'), undefined, 'independent Add RTT button must not exist');
  const before = requests.length;
  await get('btn-add-channel').fire('click');
  assert.equal(get('ch-type').value, 'serial');
  assert.equal(get('fs-serial').hidden, false);
  assert.equal(get('fs-jlinkRtt').hidden, true);
  assert.equal(requests.length, before + 1);
  pending.shift()(response({ ports: [] }));
  get('ch-type').value = 'jlinkRtt';
  await get('ch-type').fire('change');
  assert.equal(requests.length, before + 1);
  assert.equal(get('fs-serial').hidden, true);
  assert.equal(get('fs-jlinkRtt').hidden, false);
  assert.equal(get('ch-rtt-usb').hidden, false);
  assert.equal(get('ch-rtt-bridge').hidden, true);
  await get('form-channel').fire('submit');
  assert.equal(get('ch-rtt-device').getAttribute('aria-invalid'), 'true');
  get('ch-rtt-device').value = 'STM32F407VG';
  get('ch-rtt-serial').value = '4294967296';
  await get('form-channel').fire('submit');
  assert.equal(get('ch-rtt-serial').getAttribute('aria-invalid'), 'true');
  assert.equal(requests.length, before + 1);
  get('ch-rtt-mode').value = 'bridge';
  await get('ch-rtt-mode').fire('change');
  assert.equal(get('ch-rtt-bridge').hidden, false);
  assert.equal(get('ch-rtt-usb').hidden, true);
  get('ch-rtt-host').value = 'bad host';
  await get('form-channel').fire('submit');
  assert.equal(get('ch-rtt-host').getAttribute('aria-invalid'), 'true');
  get('ch-rtt-mode').value = 'usb';
  await get('ch-rtt-mode').fire('change');
  assert.equal(get('ch-error').hidden, true);
  get('ch-rtt-serial').value = '001234567';
  const saved = get('form-channel').fire('submit');
  assert.equal(requests.at(-1).url, '/api/v1/channels');
  assert.deepEqual(JSON.parse(requests.at(-1).init.body).settings, {
    mode: 'usb', device: 'STM32F407VG', interface: 'SWD', speedKHz: 4000, serialNumber: '001234567', connectTimeoutMs: 10000,
  });
  pending.shift()(response({ channel: { id: 'rtt' } }, 201));
  await saved;
  select('a');
});

await test('RTT edit restores bridge settings, switches modes and submits only active fields', async () => {
  const settings = { mode: 'bridge', host: '::1', port: 19100, connectTimeoutMs: 42 };
  openChannelDialog({ channel: { id: 'rtt', type: 'jlinkRtt', settings } });
  assert.equal(get('ch-rtt-mode').value, 'bridge');
  assert.equal(get('ch-rtt-host').value, '::1');
  assert.equal(get('ch-rtt-port').value, '19100');
  get('ch-rtt-mode').value = 'usb';
  await get('ch-rtt-mode').fire('change');
  assert.equal(get('ch-rtt-bridge').hidden, true);
  assert.equal(get('ch-rtt-usb-timeout').value, '10000');
  get('ch-rtt-device').value = 'unsubmitted';
  get('ch-rtt-mode').value = 'bridge';
  await get('ch-rtt-mode').fire('change');
  const saved = get('form-channel').fire('submit');
  assert.equal(requests.at(-1).init.method, 'PUT');
  assert.deepEqual(JSON.parse(requests.at(-1).init.body).settings, settings);
  pending.shift()(response({ channel: { id: 'rtt' } }));
  await saved;
  select('a');
});

await test('RTT logs render fragmented UTF-8 per channel/direction; Hex, gaps and close preserve byte boundaries', async () => {
  const priorRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.ResizeObserver = class { observe() {} };
  const ch = { id: 'rtt', displayName: '固件', type: 'jlinkRtt', settings: { mode: 'bridge', host: '127.0.0.1', port: 19021 } };
  S.project.channels.push(ch);
  S.runtimes.set(ch.id, { state: 'running', peers: [] });
  const data = (bytes, channelId = ch.id, direction = 'rx') => emit('data', {
    channelId, direction, timestampUs: '1', byteCount: bytes.length, data: util.bytesToB64(Uint8Array.from(bytes)),
  });
  const lastBytes = () => get('msglist').children.at(-1).querySelector('.bytes').textContent;
  const chooseView = async (value) => {
    for (const r of viewRadios.values()) r.checked = r.value === value;
    await viewRadios.get(value).fire('change');
  };
  try {
    initTerminal();
    const encoded = util.utf8('接收\r\n第二行\t\x00');
    data(encoded.subarray(0, 2));
    assert.equal(lastBytes(), '');
    data([0x41], 'a');
    assert.equal(lastBytes(), '41'); // generic binary channel alongside RTT text
    data([0x21], ch.id, 'tx');
    assert.equal(lastBytes(), '!');
    data(encoded.subarray(2));
    assert.equal(lastBytes(), '接收\r\n第二行\t␀');
    await chooseView('hex');
    assert.equal(lastBytes(), util.toHex(encoded.subarray(2)));
    select(ch.id);
    data([0x42]);
    assert.equal(lastBytes(), '42'); // explicit view survives selection and more input
    await chooseView('auto');
    assert.equal(lastBytes(), 'B');
    const totalBeforeSearch = get('msglist').childElementCount;
    get('filter-search').value = '第二行';
    await get('filter-search').fire('input');
    assert.equal(get('msglist').childElementCount, 1);
    assert.match(lastBytes(), /第二行/);
    get('filter-search').value = '';
    await get('filter-search').fire('input');
    assert.equal(get('msglist').childElementCount, totalBeforeSearch);
    data(encoded.subarray(0, 2));
    emit('gap', 'sequence_gap');
    data(encoded.subarray(2, 3));
    assert.equal(lastBytes(), '�');
    data(encoded.subarray(0, 2));
    S.runtimes.get(ch.id).state = 'stopped';
    emit('runtime', ch.id);
    assert.equal(lastBytes(), '�'); // EOF reports an unfinished character on the original row
    const before = requests.length;
    await get('mb-preview').fire('click');
    await get('mb-send').fire('click');
    assert.equal(requests.length, before, 'RTT exposes no Modbus request or preview');
  } finally {
    globalThis.requestAnimationFrame = priorRaf;
    delete globalThis.ResizeObserver;
    S.project.channels.pop();
    S.runtimes.delete(ch.id);
    select('a');
  }
});

await test('late POST responses cannot strand operation waiters after session expiry', () => {
  S.sync = 'expired';
  let result = 'pending';
  ops.track({ id: 'op-after-expiry', state: 'queued' }, (op) => { result = op; });
  assert.equal(result, null, 'report an unknown result after the event stream is closed');
  assert.equal(ops.isWaiting('op-after-expiry'), false);
  S.sync = 'ready';
});

await test('a transient operation-result failure is recovered with GET only, without resending', async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const timers = new Map();
  let timerId = 0;
  globalThis.setTimeout = (fn) => { timers.set(++timerId, fn); return timerId; };
  globalThis.clearTimeout = (id) => timers.delete(id);
  let result = null;
  const queries = [];
  ops.track({ id: 'op-recover', state: 'queued' }, (op) => { result = op; });
  globalThis.fetch = async (url, init) => {
    queries.push({ url, method: init.method });
    if (queries.length === 1) throw new Error('temporary disconnect');
    return response({ operation: { id: 'op-recover', state: 'succeeded', bytesWritten: 2 } });
  };
  try {
    await ops.reconcile(false);
    assert.equal(result, null);
    assert.equal(timers.size, 1, 'the failed read-only query must schedule recovery');
    await [...timers.values()][0]();
    assert.equal(result?.state, 'succeeded');
    assert.deepEqual(queries, [
      { url: '/api/v1/operations/op-recover', method: 'GET' },
      { url: '/api/v1/operations/op-recover', method: 'GET' },
    ]);
  } finally {
    ops.abandonAll();
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimeout;
    globalThis.clearTimeout = originalClear;
  }
});

await test('sendbar updates placeholder per encoding and navigates send history via Alt+Up/Down', async () => {
  flushFrames();
  const priorRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  S.capabilities.rawSend = { tcpClient: true };
  initSendbar();
  try {
    for (const r of radios.values()) r.checked = r.value === 'text';
    await radios.get('text').fire('change');
    assert.match(get('send-data').placeholder, /UTF-8/);
    get('send-data').value = 'status';
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      requests.push({ url, init });
      return new Promise((resolve) => pending.push(resolve));
    };
    const sending = get('send-btn').fire('click');
    pending.shift()(response({ operation: { id: 'op-hist-1', state: 'succeeded', bytesWritten: 6 } }));
    await sending;
    globalThis.fetch = fetchBefore;
    get('send-data').value = 'draft-cmd';
    await get('send-data').fire('input');
    await get('send-data').fire('keydown', { altKey: true, key: 'ArrowUp' });
    assert.equal(get('send-data').value, 'status');
    await get('send-data').fire('keydown', { altKey: true, key: 'ArrowDown' });
    assert.equal(get('send-data').value, 'draft-cmd');
  } finally {
    globalThis.requestAnimationFrame = priorRaf;
  }
});

await test('serial dialog supports preset and custom baud rates plus clickable port chips', async () => {
  await get('btn-add-channel').fire('click');
  assert.equal(get('ch-baud').value, '115200');
  assert.equal(get('ch-baud-custom').hidden, true);
  pending.shift()(response({ ports: [{ portName: 'COM12', friendlyName: 'USB-SERIAL CH340 (COM12)' }] }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(get('ch-port-chips').hidden, false);
  assert.equal(get('ch-port-chips').children.length, 1);
  await get('ch-port-chips').children[0].fire('click');
  assert.equal(get('ch-port').value, 'COM12');
  get('ch-baud').value = 'custom';
  await get('ch-baud').fire('change');
  assert.equal(get('ch-baud-custom').hidden, false);
  get('ch-baud-custom').value = '74880';
  const saved = get('form-channel').fire('submit');
  assert.equal(JSON.parse(requests.at(-1).init.body).settings.baudRate, 74880);
  pending.shift()(response({ channel: { id: 'com12' } }, 201));
  await saved;
  // Editing restores non-standard baud rate into custom input cleanly.
  openChannelDialog({ channel: { id: 'com12', type: 'serial', settings: { portName: 'COM12', baudRate: 74880, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' } } });
  assert.equal(get('ch-baud').value, 'custom');
  assert.equal(get('ch-baud-custom').value, '74880');
  assert.equal(get('ch-baud-custom').hidden, false);
  await get('ch-cancel').fire('click');
  select('a');
});

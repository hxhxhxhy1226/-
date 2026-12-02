// 纯行为回归：使用最小 DOM 和 fetch 替身检查前端字节规则、流式解码合包、两步式弹窗、目标选择与异步竞态。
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
    this.classes = new Set();
    this.classList = {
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
    const event = { target: this, preventDefault() {}, ...extra };
    return Promise.all((this.events.get(type) || []).map((fn) => fn(event)));
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  removeAttribute(key) { this.attributes.delete(key); }
  replaceChildren(...nodes) { this.children = nodes; }
  append(node) {
    if (node && node.tagName === '#FRAGMENT') this.children.push(...node.children);
    else if (node !== null && node !== undefined) this.children.push(node);
  }
  remove() {}
  insertBefore(node, ref) {
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
  }
  get childElementCount() { return this.children.length; }
  querySelector(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    return this.children.find((node) => node instanceof FakeElement && (
      selector === `.${node.className}` || (cls && node.classes.has(cls))
    ));
  }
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
const dirRadios = new Map(['', 'rx', 'tx'].map((value) => {
  const radio = new FakeElement('input');
  radio.value = value;
  radio.checked = value === '';
  return [value, radio];
}));
globalThis.Node = FakeElement;
globalThis.document = {
  activeElement: null,
  documentElement: new FakeElement('html'),
  getElementById: get,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => new FakeElement(tag),
  createDocumentFragment: () => new FakeElement('#fragment'),
  querySelector: (query) => query === 'input[name="send-enc"]:checked'
    ? [...radios.values()].find((r) => r.checked)
    : radios.get(query.match(/value="([^"]+)"/)?.[1]),
  querySelectorAll: (query) => query === 'dialog' ? [get('dlg-confirm'), get('dlg-channel')]
    : query === 'input[name="term-view"]' ? [...viewRadios.values()]
      : query === 'input[name="filter-dir"]' ? [...dirRadios.values()]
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
const { initTerminal, applyTerminalFilter } = await import(moduleUrl('terminal'));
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

await test('two-step Add Channel dialog exposes only 5 real types and validates RTT USB/bridge', async () => {
  assert.equal(get('btn-add-rtt'), undefined, 'independent Add RTT button must not exist');
  assert.equal(get('ch-type-grid').children.length, 5, 'only the 5 backend-supported channel types may appear');
  const cardTypes = get('ch-type-grid').children.map((c) => c.dataset.type);
  assert.deepEqual(cardTypes, ['serial', 'jlinkRtt', 'tcpClient', 'tcpServer', 'udp']);

  const before = requests.length;
  await get('btn-add-channel').fire('click');
  // Step 1: type picker grid
  assert.equal(get('ch-step1').hidden, false);
  assert.equal(get('ch-step2').hidden, true);
  assert.equal(get('ch-type').value, 'serial');
  assert.equal(requests.length, before, 'ports are fetched only once entering serial config');

  // Advance to Step 2 with default serial
  await get('ch-next').fire('click');
  assert.equal(get('ch-step1').hidden, true);
  assert.equal(get('ch-step2').hidden, false);
  assert.equal(get('fs-serial').hidden, false);
  assert.equal(get('fs-jlinkRtt').hidden, true);
  assert.equal(requests.length, before + 1);
  pending.shift()(response({ ports: [] }));

  // Step back to Step 1 and pick J-Link RTT card
  await get('ch-back').fire('click');
  assert.equal(get('ch-step1').hidden, false);
  assert.equal(get('ch-step2').hidden, true);
  const rttCard = get('ch-type-grid').children.find((c) => c.dataset.type === 'jlinkRtt');
  await rttCard.fire('click');
  await get('ch-next').fire('click');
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

await test('RTT edit jumps directly to Step 2, restores bridge settings, switches modes and submits only active fields', async () => {
  const settings = { mode: 'bridge', host: '::1', port: 19100, connectTimeoutMs: 42 };
  openChannelDialog({ channel: { id: 'rtt', type: 'jlinkRtt', settings } });
  assert.equal(get('ch-step1').hidden, true);
  assert.equal(get('ch-step2').hidden, false);
  assert.equal(get('ch-steps').hidden, true);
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

await test('RTT, serial, TCP & UDP terminal: fragmented UTF-8, 1B+14B coalescing, UDP non-coalescing and strict row boundaries', async () => {
  const priorRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.ResizeObserver = class { observe() {} };
  const rttCh = { id: 'rtt', displayName: '固件', type: 'jlinkRtt', settings: { mode: 'bridge', host: '127.0.0.1', port: 19021 } };
  const serCh = { id: 'ser', displayName: '串口12', type: 'serial', settings: { portName: 'COM12', baudRate: 1000000, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' } };
  const srvCh = { id: 'srv', displayName: '服务端', type: 'tcpServer', settings: { localAddress: '127.0.0.1', localPort: 9000 } };
  const udpCh = { id: 'udp', displayName: '数据报', type: 'udp', settings: { localAddress: '127.0.0.1', localPort: 8000, remoteAddress: '127.0.0.1', remotePort: 8001 } };
  S.project.channels.push(rttCh, serCh, srvCh, udpCh);
  S.channelMap = new Map(S.project.channels.map((c) => [c.id, c]));
  for (const c of [rttCh, serCh, srvCh, udpCh]) S.runtimes.set(c.id, { state: 'running', peers: [] });

  let clockUs = 1_000_000n;
  const dataAt = (bytes, { channelId = rttCh.id, direction = 'rx', tsUs = null, gapUs = 25000n, peerId, truncated } = {}) => {
    if (tsUs != null) clockUs = BigInt(tsUs);
    else clockUs += BigInt(gapUs);
    emit('data', {
      channelId, direction, timestampUs: String(clockUs), byteCount: bytes.length,
      data: util.bytesToB64(Uint8Array.from(bytes)),
      ...(peerId ? { peerId } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  };
  const lastRow = () => get('msglist').children.at(-1);
  const lastBytes = () => lastRow().querySelector('.bytes').textContent;
  const lastLen = () => lastRow().querySelector('.len').textContent;
  const chooseView = async (value) => {
    for (const r of viewRadios.values()) r.checked = r.value === value;
    await viewRadios.get(value).fire('change');
  };

  try {
    initTerminal();
    // 1. Existing RTT cross-chunk UTF-8, Hex view, search, gap & EOF behavior
    const encoded = util.utf8('接收\r\n第二行\t\x00');
    dataAt(encoded.subarray(0, 2));
    assert.equal(lastBytes(), '');
    dataAt([0x41], { channelId: 'a' });
    assert.equal(lastBytes(), '41'); // generic binary channel alongside RTT text
    dataAt([0x21], { channelId: rttCh.id, direction: 'tx' });
    assert.equal(lastBytes(), '!');
    dataAt(encoded.subarray(2));
    assert.equal(lastBytes(), '接收\r\n第二行\t␀');
    await chooseView('hex');
    assert.equal(lastBytes(), util.toHex(encoded.subarray(2)));
    select(rttCh.id);
    dataAt([0x42]);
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
    dataAt(encoded.subarray(0, 2));
    emit('gap', 'sequence_gap');
    dataAt(encoded.subarray(2, 3));
    assert.equal(lastBytes(), '\uFFFD');
    dataAt(encoded.subarray(0, 2));
    S.runtimes.get(rttCh.id).state = 'stopped';
    emit('runtime', rttCh.id);
    assert.equal(lastBytes(), '\uFFFD'); // EOF reports an unfinished character on the original row
    const before = requests.length;
    await get('mb-preview').fire('click');
    await get('mb-send').fire('click');
    assert.equal(requests.length, before, 'RTT exposes no Modbus request or preview');

    // 2. Serial 1 B + 14 B split ("the tatle is sb") coalesces within <= 15 ms & preserves exact Hex
    await get('btn-clear').fire('click');
    await chooseView('text');
    const sentence = util.utf8('the tatle is sb');
    const rowsBeforeSerial = get('msglist').childElementCount;
    dataAt(sentence.subarray(0, 1), { channelId: serCh.id, direction: 'rx', gapUs: 30000n }); // 1 B ('t')
    dataAt(sentence.subarray(1), { channelId: serCh.id, direction: 'rx', gapUs: 2000n });     // 14 B ('he tatle is sb') 2 ms later
    assert.equal(get('msglist').childElementCount, rowsBeforeSerial + 1, '1B + 14B within 2 ms must coalesce into 1 row');
    assert.equal(lastLen(), '15 B');
    assert.equal(lastBytes(), 'the tatle is sb');
    await chooseView('hex');
    assert.equal(lastBytes(), util.toHex(sentence), 'coalesced row must preserve all 15 original bytes');

    // Gap > 15 ms starts a new row
    dataAt([0xAA, 0x55], { channelId: serCh.id, direction: 'rx', gapUs: 20000n });
    assert.equal(get('msglist').childElementCount, rowsBeforeSerial + 2);
    assert.equal(lastLen(), '2 B');

    // Coalesce toggle button disables coalescing when turned off
    await get('btn-coalesce').fire('click');
    assert.equal(get('btn-coalesce').getAttribute('aria-pressed'), 'false');
    dataAt([0x31], { channelId: serCh.id, direction: 'rx', gapUs: 30000n });
    dataAt([0x32], { channelId: serCh.id, direction: 'rx', gapUs: 1000n }); // 1 ms later, but coalesce is off
    assert.equal(get('msglist').childElementCount, rowsBeforeSerial + 4);
    await get('btn-coalesce').fire('click');
    assert.equal(get('btn-coalesce').getAttribute('aria-pressed'), 'true');

    // 3. Cross-chunk Chinese UTF-8 on Serial & TCP (including multi-peer tcpServer isolation)
    await get('btn-clear').fire('click');
    await chooseView('text');
    const cnSerial = util.utf8('串口中文不乱码');
    dataAt(cnSerial.subarray(0, 1), { channelId: serCh.id, direction: 'rx', gapUs: 30000n });
    dataAt(cnSerial.subarray(1, 5), { channelId: serCh.id, direction: 'rx', gapUs: 3000n });
    dataAt(cnSerial.subarray(5), { channelId: serCh.id, direction: 'rx', gapUs: 4000n });
    assert.equal(lastBytes(), '串口中文不乱码');
    assert.equal(lastLen(), `${cnSerial.length} B`);

    // Even when > 15 ms apart (separate rows), tcpClient stateful TextDecoder prevents U+FFFD!
    const cnTcp = util.utf8('跨包解码');
    dataAt(cnTcp.subarray(0, 2), { channelId: 'a', direction: 'rx', gapUs: 30000n });
    assert.equal(lastBytes(), '');
    dataAt(cnTcp.subarray(2), { channelId: 'a', direction: 'rx', gapUs: 30000n });
    assert.equal(lastBytes(), '跨包解码');

    // tcpServer isolates decoders per peerId AND never coalesces across different peerIds
    const p1Bytes = util.utf8('甲');
    const p2Bytes = util.utf8('乙');
    const beforePeers = get('msglist').childElementCount;
    dataAt(p1Bytes.subarray(0, 2), { channelId: srvCh.id, direction: 'rx', peerId: 'p-1', gapUs: 30000n });
    dataAt(p2Bytes.subarray(0, 2), { channelId: srvCh.id, direction: 'rx', peerId: 'p-2', gapUs: 1000n });
    dataAt(p1Bytes.subarray(2), { channelId: srvCh.id, direction: 'rx', peerId: 'p-1', gapUs: 1000n });
    dataAt(p2Bytes.subarray(2), { channelId: srvCh.id, direction: 'rx', peerId: 'p-2', gapUs: 1000n });
    assert.equal(get('msglist').childElementCount, beforePeers + 4, 'interleaved peerIds must never coalesce');
    assert.equal(get('msglist').children.at(-2).querySelector('.bytes').textContent, '甲');
    assert.equal(get('msglist').children.at(-1).querySelector('.bytes').textContent, '乙');

    // 4. UDP datagrams NEVER coalesce even at 0 ms gap, preserving empty datagrams
    const beforeUdp = get('msglist').childElementCount;
    dataAt([0x00, 0xFF], { channelId: udpCh.id, direction: 'rx', gapUs: 30000n });
    dataAt([0x41], { channelId: udpCh.id, direction: 'rx', gapUs: 0n });
    dataAt([], { channelId: udpCh.id, direction: 'rx', gapUs: 0n });
    assert.equal(get('msglist').childElementCount, beforeUdp + 3, 'UDP datagrams must strictly preserve boundaries');
    assert.match(renderedText(lastRow()), /空数据报/);

    // 5. Direction alternation (RX <-> TX), lineError event, and 4096B boundary force row breaks
    const beforeBounds = get('msglist').childElementCount;
    dataAt([0x41], { channelId: serCh.id, direction: 'rx', gapUs: 30000n });
    dataAt([0x42], { channelId: serCh.id, direction: 'tx', gapUs: 1000n });
    dataAt([0x43], { channelId: serCh.id, direction: 'rx', gapUs: 1000n });
    assert.equal(get('msglist').childElementCount, beforeBounds + 3, 'RX <-> TX alternation must force line break');

    emit('lineError', { channelId: serCh.id, timestampUs: String(clockUs + 500n), errors: ['framing'] });
    dataAt([0x44], { channelId: serCh.id, direction: 'rx', gapUs: 1000n });
    assert.equal(get('msglist').childElementCount, beforeBounds + 5, 'event row must seal previous data row');

    const beforeCap = get('msglist').childElementCount;
    dataAt(new Uint8Array(3000).fill(0x55), { channelId: serCh.id, direction: 'rx', gapUs: 60000n });
    dataAt(new Uint8Array(2000).fill(0xAA), { channelId: serCh.id, direction: 'rx', gapUs: 25000n });
    assert.equal(get('msglist').childElementCount, beforeCap + 2, 'coalescing must not exceed MAX_ROW_BYTES=4096');

    // Saved filter syncs segmented direction radios
    applyTerminalFilter({ direction: 'rx', channelId: serCh.id });
    assert.equal(dirRadios.get('rx').checked, true);
    applyTerminalFilter({ direction: 'both', channelId: '' });
    assert.equal(dirRadios.get('').checked, true);
    await chooseView('auto');
  } finally {
    globalThis.requestAnimationFrame = priorRaf;
    delete globalThis.ResizeObserver;
    S.project.channels.splice(-4, 4);
    S.channelMap = new Map(S.project.channels.map((c) => [c.id, c]));
    for (const c of [rttCh, serCh, srvCh, udpCh]) S.runtimes.delete(c.id);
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
  assert.equal(get('ch-step1').hidden, false);
  await get('ch-next').fire('click');
  assert.equal(get('ch-step2').hidden, false);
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
  // Editing restores non-standard baud rate into custom input cleanly and jumps directly to Step 2.
  openChannelDialog({ channel: { id: 'com12', type: 'serial', settings: { portName: 'COM12', baudRate: 74880, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' } } });
  assert.equal(get('ch-step2').hidden, false);
  assert.equal(get('ch-baud').value, 'custom');
  assert.equal(get('ch-baud-custom').value, '74880');
  assert.equal(get('ch-baud-custom').hidden, false);
  await get('ch-cancel').fire('click');
  select('a');
});

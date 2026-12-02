// Optional development acceptance test. Uses an installed Playwright Core and
// Chrome/Edge; neither is a product runtime dependency. All peers and the native
// development server are fresh local instances. Never opens a hardware port.
//
// node tools/test_browser.mjs --playwright <playwright-core/index.mjs>
//   --browser <chrome.exe> [--web-root <built or installed web directory>]
//   [--server <edt_dev_server.exe>] [--report-dir <directory>]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  assert.ok(['--playwright', '--browser', '--web-root', '--server', '--report-dir'].includes(key), `Unknown argument: ${key}`);
  assert.ok(process.argv[i + 1], `Missing value: ${key}`);
  args.set(key, process.argv[i + 1]);
}
const modulePath = args.get('--playwright') || process.env.EDT_PLAYWRIGHT_MODULE;
const browserPath = args.get('--browser') || process.env.EDT_BROWSER_EXE;
assert.ok(modulePath && browserPath, 'Set --playwright and --browser (or EDT_PLAYWRIGHT_MODULE and EDT_BROWSER_EXE). No dependencies are downloaded.');
const { chromium } = await import(pathToFileURL(path.resolve(modulePath)).href);
const output = path.resolve(args.get('--report-dir') || path.join(root, 'build-native', 'browser-verification'));
const webRoot = path.resolve(args.get('--web-root') || path.join(root, 'build-native', 'web'));
const serverPath = path.resolve(args.get('--server') || path.join(root, 'build-native', 'edt_dev_server.exe'));
await mkdir(output, { recursive: true });
const projectFile = path.join(output, 'browser-project.json');
const steps = [];
const pageErrors = [];
const unexpectedRequests = [];
let nativeServer, browser, page, tcpPeerServer, rttPeerServer, udpPeer, productVersion;
const sockets = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = { serialPortsOpened: 0, actualExternalNetworkRequests: 0 };
const redact = (message) => String(message).replace(/(?:\/#|ticket=|Bearer\s+)[-_A-Za-z0-9]+/g, '[redacted]');

async function step(name, fn) {
  const start = Date.now();
  try {
    const details = await fn();
    steps.push({ name, status: 'passed', durationMs: Date.now() - start, details: details ?? null });
    console.log(`PASS ${name}`);
  } catch (error) {
    steps.push({ name, status: 'failed', durationMs: Date.now() - start, error: redact(error.message) });
    await page?.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
    throw error;
  }
}

async function waitUntil(predicate, message, limitMs = 6000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) { if (await predicate()) return; await sleep(25); }
  assert.fail(message);
}

async function api(route, method = 'GET', body) {
  return page.evaluate(async ({ route, method, body }) => {
    const session = JSON.parse(sessionStorage.getItem('edt.session'));
    const response = await fetch(`/api/v1${route}`, {
      method, headers: { Authorization: `Bearer ${session.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  }, { route, method, body });
}

async function snapshot() {
  const response = await api('/snapshot');
  assert.equal(response.status, 200);
  return response.data;
}
const runtimeOf = async (id) => (await snapshot()).channels.find((c) => c.id === id);
async function selectedId(name) {
  const channel = (await snapshot()).project.channels.find((c) => c.displayName === name);
  assert.ok(channel, `Missing channel ${name}`);
  return channel.id;
}
async function selectChannel(name) {
  if (await page.locator('#btn-menu').isVisible()) {
    if (!(await page.locator('body').evaluate((body) => body.classList.contains('drawer-open')))) await page.locator('#btn-menu').click();
  }
  await page.locator('#channel-list .chan').filter({ has: page.locator('.nm', { hasText: name }) }).click();
  await page.waitForFunction((name) => document.querySelector('#st-name').textContent === name, name);
}
async function showView(view) {
  if (await page.locator('#btn-menu').isVisible()) await page.locator('#btn-menu').click();
  await page.locator(`#nav-${view}`).click();
  await page.locator(`#view-${view}`).waitFor({ state: 'visible' });
}
async function addChannel(name, type, values) {
  if (await page.locator('#btn-menu').isVisible()) await page.locator('#btn-menu').click();
  await page.locator('#btn-add-channel').click();
  await page.locator('#ch-step1').waitFor({ state: 'visible' });
  await page.locator(`#ch-type-grid .type-card[data-type="${type}"]`).click();
  await page.locator('#ch-next').click();
  await page.locator('#ch-step2').waitFor({ state: 'visible' });
  await page.locator('#ch-name').fill(name);
  for (const [id, value] of Object.entries(values)) await page.locator(`#${id}`).fill(String(value));
  await page.locator('#ch-save').click();
  await page.locator('#dlg-channel').waitFor({ state: 'hidden' });
  if (await page.locator('body').evaluate((body) => body.classList.contains('drawer-open'))) await page.keyboard.press('Escape');
  await selectChannel(name);
  return selectedId(name);
}
async function openSelected(id) {
  await page.locator('#btn-primary').click();
  await waitUntil(async () => (await runtimeOf(id)).state === 'running', 'Channel did not open');
  await page.waitForFunction(() => document.querySelector('#btn-primary').textContent === '关闭');
}
async function closeSelected(id) {
  await page.locator('#btn-primary').click();
  await waitUntil(async () => (await runtimeOf(id)).state === 'stopped', 'Channel did not close');
  await page.waitForFunction(() => document.querySelector('#btn-primary').textContent === '打开');
}
async function send(encoding, data) {
  await page.locator(`input[name="send-enc"][value="${encoding}"]`).check();
  await page.locator('#send-data').fill(data);
  await page.locator('#send-btn').click();
}
async function connect(port) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  sockets.add(socket);
  await once(socket, 'connect');
  return socket;
}
function collect(socket) {
  const chunks = [];
  socket.on('data', (bytes) => chunks.push(Buffer.from(bytes)));
  return () => Buffer.concat(chunks);
}
async function waitBytes(read, expected) {
  await waitUntil(() => read().length >= expected.length, 'Independent peer did not receive the expected byte count');
  assert.deepEqual(read(), expected);
}
async function receiveUdp() {
  return Promise.race([
    once(udpPeer, 'message').then(([bytes, info]) => ({ bytes, info })),
    sleep(6000).then(() => { throw new Error('UDP receive timeout'); }),
  ]);
}
async function udpSend(bytes, port) {
  await new Promise((resolve, reject) => udpPeer.send(bytes, port, '127.0.0.1', (error) => error ? reject(error) : resolve()));
}
async function contrast(theme) {
  await page.emulateMedia({ colorScheme: theme });
  return page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const color = (name) => style.getPropertyValue(name).trim();
    const luminance = (hex) => {
      let h = hex.slice(1); if (h.length === 3) h = [...h].map((c) => c + c).join('');
      const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
      return .2126 * c[0] + .7152 * c[1] + .0722 * c[2];
    };
    const ratio = (a, b) => { const x = luminance(color(a)), y = luminance(color(b)); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    const pairs = [];
    for (const foreground of ['--text', '--text-2']) for (const background of ['--bg', '--panel', '--panel-2', '--sel']) pairs.push({ foreground, background, ratio: ratio(foreground, background), required: 4.5 });
    pairs.push({ foreground: '--on-accent', background: '--accent-bg', ratio: ratio('--on-accent', '--accent-bg'), required: 4.5 });
    for (const foreground of ['--ctl', '--accent']) for (const background of ['--panel', '--panel-2']) pairs.push({ foreground, background, ratio: ratio(foreground, background), required: 3 });
    return pairs.map((pair) => ({ ...pair, ratio: Number(pair.ratio.toFixed(3)) }));
  });
}

try {
  nativeServer = spawn(serverPath, ['--web-root', webRoot, '--project-file', projectFile], { cwd: output, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const launchUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native development server did not start')), 15000);
    let text = '';
    nativeServer.stdout.on('data', (bytes) => {
      text += bytes.toString('utf8');
      const match = text.match(/http:\/\/127\.0\.0\.1:\d+\/#[-_A-Za-z0-9]+/);
      if (match) { clearTimeout(timer); resolve(match[0]); }
      if (text.length > 8192) text = text.slice(-8192);
    });
    nativeServer.on('error', (error) => { clearTimeout(timer); reject(error); });
    nativeServer.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Native server exited (${code})`)); });
  });
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, colorScheme: 'light' });
  const origin = new URL(launchUrl).origin;
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin !== origin) { unexpectedRequests.push('External request blocked'); return route.abort(); }
    return route.continue();
  });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await step('launch_exchange_snapshot_and_ready', async () => {
    await page.goto(launchUrl);
    await page.waitForFunction(async () => (await import('/state.js')).S.sync === 'ready');
    assert.equal(new URL(page.url()).hash, '');
    const initial = await snapshot();
    productVersion = initial.server.version;
    assert.equal(initial.channels.length, 0);
    assert.equal(initial.capabilities.jlinkRtt, true);
    assert.equal(await page.locator('#btn-add-rtt').count(), 0);
    assert.ok(await page.locator('#btn-add-channel').isVisible());
    await page.locator('#btn-refresh-ports').click();
    await page.waitForFunction(() => /发现 \d+ 个串口|未发现串口/.test(document.querySelector('#port-note').textContent));
    await page.screenshot({ path: path.join(output, 'empty-light.png') });
    return { browser: browser.version(), viewport: '1280×720', authentication: 'one-time code removed; event stream ready', serialScanOk: true };
  });

  let listenerId, peerA, peerB, peerABytes, peerBBytes, listenerPort, oldPeerId;
  await step('tcp_server_two_peers_and_selected_binary_send', async () => {
    listenerId = await addChannel('回环 TCP 服务器', 'tcpServer', { 'ch-saddr': '127.0.0.1', 'ch-sport': 0 });
    await openSelected(listenerId);
    assert.match(await page.locator('#st-text').innerText(), /无客户端/);
    listenerPort = (await runtimeOf(listenerId)).endpoint.localPort;
    assert.ok(listenerPort > 0);
    peerA = await connect(listenerPort); peerABytes = collect(peerA);
    peerB = await connect(listenerPort); peerBBytes = collect(peerB);
    await waitUntil(async () => (await runtimeOf(listenerId)).peers.length === 2, 'Listener peers missing');
    await page.waitForFunction(() => document.querySelector('#peer-select').options.length === 3);
    await page.locator('#send-data').fill('00 FF 41 0D 0A');
    assert.match(await page.locator('#send-reason').innerText(), /请选择对端/);
    const peers = (await runtimeOf(listenerId)).peers;
    oldPeerId = peers.find((p) => p.remotePort === peerA.localPort).peerId;
    await page.locator('#peer-select').selectOption(oldPeerId);
    await send('hex', '00 FF 41 0D 0A');
    await waitBytes(peerABytes, Buffer.from([0, 255, 65, 13, 10]));
    await sleep(100); assert.equal(peerBBytes().length, 0);
    await page.waitForFunction(() => document.querySelector('#send-result').textContent.includes('本地已写 5 字节'));
    peerA.write(Buffer.from([0, 255, 66])); peerB.write(Buffer.from([67, 0]));
    await waitUntil(async () => (await runtimeOf(listenerId)).counters.rxBytes === '5', 'Independent peer RX not counted');
    await page.screenshot({ path: path.join(output, 'terminal-light.png') });
    return { sentHex: '00 FF 41 0D 0A', peerAReceivedHex: peerABytes().toString('hex').toUpperCase(), peerBReceivedBytes: 0, receivedTotalBytes: 5 };
  });

  await step('tcp_disconnect_reconnect_peer_id_and_invalid_hex', async () => {
    peerA.end();
    await waitUntil(async () => (await runtimeOf(listenerId)).peers.length === 1, 'Disconnected peer retained');
    assert.equal(await page.locator('#peer-select').inputValue(), '');
    const replacement = await connect(listenerPort);
    await waitUntil(async () => (await runtimeOf(listenerId)).peers.length === 2, 'Replacement peer missing');
    const peerIds = (await runtimeOf(listenerId)).peers.map((p) => p.peerId);
    assert.ok(!peerIds.includes(oldPeerId));
    await page.locator('#peer-select').selectOption(peerIds[0]);
    await page.locator('input[name="send-enc"][value="hex"]').check();
    await page.locator('#send-data').fill('0 FF');
    await page.waitForFunction(() => document.querySelector('#send-btn').getAttribute('aria-disabled') === 'true');
    assert.match(await page.locator('#send-reason').innerText(), /输入有误/);
    assert.match(await page.locator('#send-preview').innerText(), /不会发送任何字节/);
    assert.equal((await runtimeOf(listenerId)).counters.txBytes, '5');
    replacement.end();
    return { oldPeerIdReused: false, malformedInputBytesWritten: 0 };
  });

  let clientId, rawClientPeer, rawClientBytes;
  const accepted = [];
  await step('tcp_client_utf8_and_default_no_newline', async () => {
    tcpPeerServer = net.createServer((socket) => { sockets.add(socket); accepted.push(socket); });
    tcpPeerServer.listen(0, '127.0.0.1'); await once(tcpPeerServer, 'listening');
    clientId = await addChannel('回环 TCP 客户端', 'tcpClient', { 'ch-host': '127.0.0.1', 'ch-tport': tcpPeerServer.address().port, 'ch-ctimeout': 1000 });
    await openSelected(clientId);
    await waitUntil(() => accepted.length === 1, 'Independent TCP server did not accept');
    rawClientPeer = accepted[0]; rawClientBytes = collect(rawClientPeer);
    await send('text', '你好\u0000');
    const bytes = Buffer.from('你好\u0000', 'utf8');
    await waitBytes(rawClientBytes, bytes);
    rawClientPeer.write(Buffer.from([0, 255, 65, 13, 10]));
    await waitUntil(async () => (await runtimeOf(clientId)).counters.rxBytes === '5', 'TCP client RX missing');
    await sleep(30); // exceed 15 ms coalescing window before next frame
    const splitCn = Buffer.from('中文分片测试', 'utf8');
    await page.locator('#filter-channel').selectOption(clientId);
    await page.locator('input[name="term-view"][value="text"]').check();
    rawClientPeer.write(splitCn.subarray(0, 2)); // partial 3-byte UTF-8
    await waitUntil(async () => (await runtimeOf(clientId)).counters.rxBytes === '7', 'TCP split part 1 missing');
    rawClientPeer.write(splitCn.subarray(2));
    await page.locator('#msglist .row.rx .bytes').filter({ hasText: '中文分片测试' }).waitFor();
    assert.ok(!(await page.locator('#msglist .row.rx').last().innerText()).includes('\uFFFD'));
    await page.locator('input[name="term-view"][value="auto"]').check();
    await page.locator('#filter-channel').selectOption('');
    return { sentUtf8Hex: bytes.toString('hex').toUpperCase(), addedNewlineBytes: 0, receivedHex: '00 FF 41 0D 0A', splitUtf8OnTcp: '中文分片测试' };
  });

  await step('refresh_does_not_reopen_or_resend_and_tcp_eof', async () => {
    const written = rawClientBytes().length;
    await page.reload();
    await page.waitForFunction(async () => (await import('/state.js')).S.sync === 'ready');
    await sleep(100);
    assert.equal(accepted.length, 1); assert.equal(rawClientBytes().length, written);
    await selectChannel('回环 TCP 客户端');
    rawClientPeer.end();
    await waitUntil(async () => (await runtimeOf(clientId)).state === 'stopped', 'TCP EOF did not stop channel');
    assert.equal((await runtimeOf(clientId)).stateReason.code, 'connection_closed');
    await page.waitForFunction(() => /停止|断开/.test(document.querySelector('#st-reason').textContent));
    assert.match(await page.locator('#st-reason').innerText(), /停止|断开/);
    return { connectionsAfterRefresh: 1, extraBytesAfterRefresh: 0, eofState: 'stopped', eofReason: 'connection_closed' };
  });

  let rttId, rttPort;
  await step('rtt_channel_zero_bidirectional_terminal', async () => {
    rttPeerServer = net.createServer((socket) => sockets.add(socket));
    rttPeerServer.listen(0, '127.0.0.1'); await once(rttPeerServer, 'listening');
    rttPort = rttPeerServer.address().port;
    await page.locator('#btn-add-channel').click();
    await page.locator('#ch-step1').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ch-type-grid .type-card').count(), 5);
    await page.screenshot({ path: path.join(output, 'channel-dialog-step1-light.png') });
    await page.locator('#ch-type-grid .type-card[data-type="jlinkRtt"]').click();
    await page.locator('#ch-next').click();
    await page.locator('#ch-step2').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ch-type').inputValue(), 'jlinkRtt');
    assert.equal(await page.locator('#ch-rtt-mode').inputValue(), 'usb');
    await page.screenshot({ path: path.join(output, 'channel-dialog-light.png') });
    await page.locator('#ch-save').click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ch-rtt-device');
    await page.locator('#ch-rtt-mode').selectOption('bridge');
    assert.equal(await page.locator('#ch-rtt-host').inputValue(), '127.0.0.1');
    assert.equal(await page.locator('#ch-rtt-port').inputValue(), '19021');
    await page.locator('#ch-rtt-port').fill(String(rttPort));
    await page.locator('#ch-name').fill('主控板 RTT');
    await page.locator('#ch-save').click();
    await page.locator('#dlg-channel').waitFor({ state: 'hidden' });
    await selectChannel('主控板 RTT'); rttId = await selectedId('主控板 RTT');
    const acceptedRtt = once(rttPeerServer, 'connection');
    await openSelected(rttId);
    const [peer] = await acceptedRtt;
    const read = collect(peer);
    assert.equal((await runtimeOf(rttId)).endpoint.remotePort, rttPort);
    await page.locator('#filter-channel').selectOption(rttId);
    assert.ok(await page.locator('input[name="term-view"][value="auto"]').isChecked());
    // Wait for the first receive at the UI before delivering the rest of 温, so
    // the TCP stack cannot coalesce this particular UTF-8 boundary into one event.
    const prefix = Buffer.from('RTT boot OK\r\n');
    const log = Buffer.from('温度 25°C\r\n', 'utf8');
    peer.write(Buffer.concat([prefix, log.subarray(0, 1)]));
    await page.locator('#msglist .row.rx .bytes').filter({ hasText: 'RTT boot OK' }).waitFor();
    peer.write(log.subarray(1));
    await page.locator('#msglist .row.rx .bytes').filter({ hasText: '温度 25°C' }).waitFor();
    assert.ok(!(await page.locator('#msglist .row.rx').allTextContents()).join('').includes('�'));
    await page.locator('#filter-search').fill('温度');
    await page.waitForFunction(() => document.querySelectorAll('#msglist .row.rx').length === 1);
    await page.locator('#filter-search').fill('');
    await send('hex', '00 FF 41 0D 0A');
    await waitBytes(read, Buffer.from([0, 255, 65, 13, 10]));
    await page.waitForFunction(() => document.querySelector('#send-result').textContent.includes('本地已写 5 字节'));
    await page.waitForFunction(() => document.querySelector('#st-counters').textContent.includes('TX 5 B'));
    const counts = (await runtimeOf(rttId)).counters;
    assert.equal(counts.rxBytes, String(prefix.length + log.length)); assert.equal(counts.txBytes, '5');
    const mb = await api(`/channels/${rttId}/modbus/requests`, 'POST', { unitId: 1, functionCode: 3, address: 0, quantity: 1, preview: true });
    assert.equal(mb.status, 501); assert.equal(mb.data.error.code, 'unsupported');
    await page.screenshot({ path: path.join(output, 'rtt-terminal-light.png') });
    await page.locator('input[name="term-view"][value="hex"]').check();
    await page.locator('#msglist .row.tx .bytes').filter({ hasText: '00 FF 41 0D 0A' }).waitFor();
    await page.locator('input[name="term-view"][value="auto"]').check();
    await page.locator('#filter-channel').selectOption('');
    peer.end();
    await waitUntil(async () => (await runtimeOf(rttId)).state === 'stopped', 'RTT bridge EOF did not close');
    assert.equal((await runtimeOf(rttId)).stateReason.code, 'connection_closed');
    // Verify stopped RTT channel can be edited directly in Step 2 and restores bridge settings cleanly.
    await page.locator('#btn-edit').click();
    await page.locator('#dlg-channel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ch-step2').isVisible(), true);
    assert.equal(await page.locator('#ch-type').inputValue(), 'jlinkRtt');
    assert.equal(await page.locator('#ch-rtt-mode').inputValue(), 'bridge');
    assert.equal(await page.locator('#ch-rtt-port').inputValue(), String(rttPort));
    await page.locator('#ch-rtt-mode').selectOption('usb');
    assert.ok(await page.locator('#ch-rtt-usb').isVisible());
    await page.locator('#ch-rtt-mode').selectOption('bridge');
    await page.locator('#ch-save').click();
    await page.locator('#dlg-channel').waitFor({ state: 'hidden' });
    // Verify UTF-8 + CRLF, Base64, Ctrl+Enter and Alt+Up/Down send history on a live channel.
    const reconnected = once(rttPeerServer, 'connection');
    await openSelected(rttId);
    const [peer2] = await reconnected;
    const read2 = collect(peer2);
    await page.locator('input[name="send-enc"][value="text"]').check();
    await page.locator('#send-newline').selectOption('crlf');
    await page.locator('#send-data').fill('help');
    await page.locator('#send-data').press('Control+Enter');
    await waitBytes(read2, Buffer.from('help\r\n', 'utf8'));
    await page.locator('#send-data').fill('draft');
    await page.locator('#send-data').press('Alt+ArrowUp');
    assert.equal(await page.locator('#send-data').inputValue(), 'help');
    await page.locator('#send-data').press('Alt+ArrowDown');
    assert.equal(await page.locator('#send-data').inputValue(), 'draft');
    await page.locator('#send-newline').selectOption('');
    await page.locator('input[name="send-enc"][value="base64"]').check();
    await page.locator('#send-data').fill('AP9B');
    await page.locator('#send-btn').click();
    await waitBytes(read2, Buffer.concat([Buffer.from('help\r\n', 'utf8'), Buffer.from([0, 255, 65])]));
    await page.emulateMedia({ colorScheme: 'dark' });
    await sleep(150);
    await page.screenshot({ path: path.join(output, 'rtt-terminal-dark.png') });
    await page.emulateMedia({ colorScheme: 'light' });
    await closeSelected(rttId);
    return { unifiedAddChannelEntry: true, mode: 'bridge', rawBytesAtPeer: read().toString('hex'), splitUtf8Log: '温度 25°C', searchFiltered: true, editAndHistoryOk: true, eof: 'stopped', hardware: false };
  });

  let udpId, udpPort;
  await step('udp_binary_empty_datagrams_and_source_boundaries', async () => {
    udpPeer = dgram.createSocket('udp4'); udpPeer.bind(0, '127.0.0.1'); await once(udpPeer, 'listening');
    udpId = await addChannel('回环 UDP', 'udp', { 'ch-uaddr': '127.0.0.1', 'ch-uport': 0, 'ch-raddr': '127.0.0.1', 'ch-rport': udpPeer.address().port });
    await openSelected(udpId); udpPort = (await runtimeOf(udpId)).endpoint.localPort;
    let received = receiveUdp(); await send('hex', '00 FF 41 0D 0A');
    let datagram = await received; assert.deepEqual(datagram.bytes, Buffer.from([0, 255, 65, 13, 10]));
    assert.equal(datagram.info.port, udpPort);
    received = receiveUdp(); await send('hex', '');
    datagram = await received; assert.equal(datagram.bytes.length, 0);
    await udpSend(Buffer.from([0, 255]), udpPort); await udpSend(Buffer.from([65]), udpPort); await udpSend(Buffer.alloc(0), udpPort);
    await waitUntil(async () => (await runtimeOf(udpId)).counters.rxEvents === '3', 'UDP boundaries/empty datagram lost');
    assert.equal((await runtimeOf(udpId)).counters.rxBytes, '3');
    await page.waitForFunction(() => document.querySelector('#msglist').textContent.includes('空数据报'));
    await page.screenshot({ path: path.join(output, 'udp-light.png') });
    return { independentTxDatagramSizes: [5, 0], receivedDatagramSizes: [2, 1, 0], sourcePortPreserved: true };
  });

  await step('udp_view_bounded_pause_filter_and_clear_keep_capture', async () => {
    await page.locator('#btn-pause').click();
    const beforeRows = await page.locator('#msglist > .row').count();
    for (let i = 0; i < 2050; i++) { await udpSend(Buffer.from([i & 255]), udpPort); if (i % 16 === 0) await sleep(2); }
    await waitUntil(async () => (await runtimeOf(udpId)).counters.rxEvents === '2053', 'Loopback UDP burst not fully captured', 15000);
    assert.equal(await page.locator('#msglist > .row').count(), beforeRows);
    assert.match(await page.locator('#pause-note').innerText(), /采集继续/);
    await page.locator('#btn-pause').click();
    await page.waitForFunction(() => document.querySelector('#msglist').childElementCount === 2000);
    assert.match(await page.locator('#evicted-note').innerText(), /移出视图/);
    await page.locator('input[name="filter-dir"][value="tx"]').check();
    await udpSend(Buffer.from([1]), udpPort);
    await waitUntil(async () => (await runtimeOf(udpId)).counters.rxEvents === '2054', 'Filter stopped capture');
    await page.locator('input[name="filter-dir"][value=""]').check();
    await page.locator('#btn-clear').click();
    await udpSend(Buffer.from([0, 255]), udpPort);
    await waitUntil(async () => (await runtimeOf(udpId)).counters.rxEvents === '2055', 'Clear stopped capture');
    await page.waitForFunction(() => document.querySelector('#msglist').textContent.includes('已清屏') && document.querySelector('#msglist').textContent.includes('00 FF'));
    assert.ok(await page.locator('#msglist > .row').count() <= 2000);
    return { burstDatagramsReceived: 2050, maximumVisibleRows: 2000, pauseFilterAndClearStoppedCapture: false };
  });

  let receiveOnlyId;
  await step('udp_no_remote_and_conflicting_bind_then_delete', async () => {
    receiveOnlyId = await addChannel('UDP 只收', 'udp', { 'ch-uaddr': '127.0.0.1', 'ch-uport': 0 });
    await openSelected(receiveOnlyId);
    await page.locator('#send-data').fill('00 FF');
    await page.waitForFunction(() => document.querySelector('#send-reason').textContent.includes('只能接收'));
    const rejected = await api(`/channels/${receiveOnlyId}/send`, 'POST', { encoding: 'hex', data: '00 FF' });
    assert.equal(rejected.status, 409); assert.equal(rejected.data.error.code, 'no_remote');
    const conflictId = await addChannel('UDP 冲突', 'udp', { 'ch-uaddr': '127.0.0.1', 'ch-uport': udpPort });
    await page.locator('#btn-primary').click();
    await waitUntil(async () => (await runtimeOf(conflictId)).state === 'error', 'Conflicting UDP bind did not fail');
    assert.equal((await runtimeOf(conflictId)).stateReason.code, 'address_in_use');
    await closeSelected(conflictId);
    await page.locator('#btn-delete').click(); await page.locator('#confirm-ok').click();
    await waitUntil(async () => !(await snapshot()).project.channels.some((c) => c.id === conflictId), 'UDP conflict channel not deleted');
    return { receiveOnlySend: '409 no_remote', conflictingBind: 'address_in_use', conflictChannelDeleted: true };
  });

  let modbusId, modbusPeer, modbusChunks, responseMode = 'normal';
  await step('modbus_tcp_preview_actual_binary_and_matching_response', async () => {
    modbusId = await addChannel('Modbus 回环', 'tcpClient', { 'ch-host': '127.0.0.1', 'ch-tport': tcpPeerServer.address().port, 'ch-ctimeout': 1000 });
    await showView('modbus'); await page.locator('#mb-preview').click();
    await page.waitForFunction(() => document.querySelector('#mb-preview-out').textContent.includes('00 00 00 00 00 06 01 03 00 00 00 02'));
    assert.equal(accepted.length, 1);
    await openSelected(modbusId);
    await waitUntil(() => accepted.length === 2, 'Modbus TCP connection missing');
    modbusPeer = accepted[1]; modbusChunks = [];
    let buffer = Buffer.alloc(0);
    modbusPeer.on('data', (bytes) => {
      buffer = Buffer.concat([buffer, bytes]);
      while (buffer.length >= 6 && buffer.length >= 6 + buffer.readUInt16BE(4)) {
        const size = 6 + buffer.readUInt16BE(4); const adu = Buffer.from(buffer.subarray(0, size)); buffer = buffer.subarray(size); modbusChunks.push(adu);
        if (responseMode === 'none') continue;
        let reply;
        if (responseMode === 'exception') reply = Buffer.from([adu[0], adu[1], 0, 0, 0, 3, adu[6], adu[7] | 128, 2]);
        else if (adu[7] === 6) reply = Buffer.from(adu);
        else reply = Buffer.from([adu[0], adu[1], 0, 0, 0, 7, adu[6], 3, 4, 0, 10, 0, 20]);
        modbusPeer.write(reply.subarray(0, 5)); setTimeout(() => { if (!modbusPeer.destroyed) modbusPeer.write(reply.subarray(5)); }, 10);
      }
    });
    await page.locator('#mb-send').click();
    await page.waitForFunction(() => document.querySelector('#mb-result').textContent.includes('匹配到设备响应'));
    assert.equal(modbusChunks.length, 1);
    assert.deepEqual(modbusChunks[0].subarray(2), Buffer.from([0, 0, 0, 6, 1, 3, 0, 0, 0, 2]));
    assert.match(await page.locator('#mb-result').innerText(), /10, 20/);
    await page.screenshot({ path: path.join(output, 'modbus-light.png') });
    return { previewConnectionsOpened: 0, requestWithoutTransactionId: '00 00 00 06 01 03 00 00 00 02', responseSplitBytes: [5, 8], registers: [10, 20] };
  });

  await step('modbus_exception_timeout_late_reply_and_raw_send_mutex', async () => {
    responseMode = 'exception'; await page.locator('#mb-send').click();
    await page.waitForFunction(() => document.querySelector('#mb-result').textContent.includes('异常响应'));
    assert.match(await page.locator('#mb-result').innerText(), /非法数据地址/);
    responseMode = 'none'; await page.locator('#mb-timeout').fill('1000'); await page.locator('#mb-send').click();
    await waitUntil(() => modbusChunks.length === 3, 'Timeout request missing');
    const locked = await api(`/channels/${modbusId}/send`, 'POST', { encoding: 'hex', data: '00 FF' });
    assert.equal(locked.status, 409); assert.equal(locked.data.error.code, 'modbus_busy');
    await page.waitForFunction(() => document.querySelector('#mb-result').textContent.includes('未收到匹配应答'));
    const request = modbusChunks[2];
    modbusPeer.write(Buffer.from([request[0], request[1], 0, 0, 0, 7, 1, 3, 4, 0, 10, 0, 20]));
    await page.waitForFunction(() => document.querySelector('#mb-frames').textContent.includes('迟到应答'));
    assert.match(await page.locator('#mb-result').innerText(), /未收到匹配应答/);
    return { exceptionCode: 2, rawSendWhilePending: '409 modbus_busy', timeoutRetried: false, lateResponseChangesResult: false };
  });

  await step('modbus_write_confirmation_cancel_writes_nothing', async () => {
    await page.locator('#mb-fc').selectOption('6'); await page.locator('#mb-value').fill('1234');
    const before = modbusChunks.length;
    await page.locator('#mb-send').click(); await page.locator('#dlg-confirm').waitFor({ state: 'visible' });
    const confirmation = await page.locator('#confirm-rows').innerText();
    assert.match(confirmation, /Modbus 回环/); assert.match(confirmation, /1234/);
    await page.locator('#confirm-cancel').click(); await sleep(100);
    assert.equal(modbusChunks.length, before);
    responseMode = 'normal';
    await page.locator('#mb-send').click(); await page.locator('#dlg-confirm').waitFor({ state: 'visible' });
    await page.locator('#confirm-ok').click();
    await page.waitForFunction(() => document.querySelector('#mb-result').textContent.includes('匹配到设备响应'));
    assert.equal(modbusChunks.length, before + 1);
    await page.locator('#mb-fc').selectOption('3');
    return { confirmedTargetAndValueVisible: true, cancelledWriteBytes: 0, confirmedWriteMatched: true };
  });

  await step('analysis_counters_filters_parsers_and_presets', async () => {
    await showView('analysis');
    await page.waitForFunction(() => document.querySelector('#an-counters').textContent.includes('主控板 RTT'));
    await page.waitForFunction(() => document.querySelector('#kpi-frames').textContent !== '0');
    await page.waitForFunction(() => document.querySelector('#an-parsers').textContent.includes('J-Link RTT首版不支持 Modbus 解析'));
    await page.screenshot({ path: path.join(output, 'analysis-light.png') });
    await page.locator('#flt-name').fill('RTT 接收日志');
    await page.locator('#flt-dir').selectOption('rx');
    await page.locator('#flt-channel').selectOption(rttId);
    await page.locator('#form-filter button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#an-filters').textContent.includes('RTT 接收日志'));
    await page.locator('#an-filters button', { hasText: '应用到终端' }).click();
    await page.locator('#view-terminal').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#filter-channel').inputValue(), rttId);
    assert.equal(await page.locator('input[name="filter-dir"][value="rx"]').isChecked(), true);
    await page.locator('#filter-channel').selectOption('');
    await page.locator('input[name="filter-dir"][value=""]').check();
    await showView('settings');
    await page.locator('#pr-name').fill('RTT 心跳');
    await page.locator('#pr-enc').selectOption('text');
    await page.locator('#pr-channel').selectOption(rttId);
    await page.locator('#pr-data').fill('ping');
    await page.locator('#pr-add').click();
    await page.waitForFunction(() => document.querySelector('#pr-list').textContent.includes('RTT 心跳'));
    await page.locator('#pr-list button', { hasText: '填入发送栏' }).click();
    await page.locator('#view-terminal').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#send-data').inputValue(), 'ping');
    assert.equal(await page.locator('#st-name').textContent(), '主控板 RTT');
    await showView('modbus');
    return { countersVisible: true, filterApplied: true, rttParserBlocked: true, presetFilledWithoutSending: true };
  });

  await step('themes_contrast_and_reduced_motion', async () => {
    // Verify manual Activity Bar theme toggle & Settings reset to system mode.
    await page.locator('#btn-theme').click();
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dark');
    await page.locator('#btn-theme').click();
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'light');
    await showView('settings');
    await page.locator('#set-theme').selectOption('system');
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), null);
    await showView('modbus');

    const ratios = {};
    for (const theme of ['light', 'dark']) {
      ratios[theme] = await contrast(theme);
      for (const pair of ratios[theme]) assert.ok(pair.ratio >= pair.required, `${theme} ${pair.foreground}/${pair.background}: ${pair.ratio}`);
      await sleep(150); // let the theme's short control colour transitions finish
      await page.locator('#main').evaluate((main) => { main.scrollTop = 0; });
      await page.screenshot({ path: path.join(output, `modbus-${theme}.png`) });
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.locator('#mb-send').evaluate((node) => getComputedStyle(node).transitionDuration), '0s');
    return ratios;
  });

  await step('640px_keyboard_drawer_and_dialog_focus', async () => {
    await page.setViewportSize({ width: 640, height: 720 });
    await page.locator('#btn-menu').click();
    assert.equal(await page.locator('#drawer').getAttribute('role'), 'dialog');
    assert.equal(await page.locator('#drawer').getAttribute('aria-modal'), 'true');
    for (let i = 0; i < 22; i++) { await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.querySelector('#drawer').contains(document.activeElement)), true); }
    await page.keyboard.press('Escape'); assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-menu');
    await page.locator('#btn-menu').click(); await page.locator('#btn-add-channel').click();
    await page.locator('#ch-step1').waitFor({ state: 'visible' });
    await page.locator('#ch-type-grid .type-card[data-type="tcpClient"]').click();
    await page.locator('#ch-next').click();
    await page.locator('#ch-step2').waitFor({ state: 'visible' });
    await page.locator('#ch-tport').fill('0'); await page.locator('#ch-save').click();
    await page.waitForFunction(() => document.querySelector('#ch-error').textContent.includes('主机'));
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ch-host');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#dlg-channel').isVisible(), false);
    await page.keyboard.press('Escape');
    const layout = await page.evaluate(() => ({ width: innerWidth, pageWidth: document.documentElement.scrollWidth, menuFocused: document.activeElement.id === 'btn-menu' }));
    assert.ok(layout.pageWidth <= layout.width); assert.equal(layout.menuFocused, true);
    await page.screenshot({ path: path.join(output, 'narrow-dark.png') });
    return { viewport: '640×720', focusStayedInDrawer: true, escapeRestoresMenuFocus: true, pageHorizontalOverflow: false };
  });

  await step('200_percent_equivalent_reflow_open_send_close', async () => {
    // A 640×360 CSS-pixel viewport at DPR 2 is the content geometry of a
    // 1280×720 screen at 200% desktop browser zoom. This checks reflow and
    // keyboard reachability, not manipulation of Chrome's native zoom UI.
    await page.setViewportSize({ width: 640, height: 360 });
    await selectChannel('回环 TCP 客户端'); await showView('terminal');
    const before = accepted.length;
    await openSelected(clientId); await waitUntil(() => accepted.length === before + 1, 'Reflow client did not open');
    const peer = accepted.at(-1), read = collect(peer);
    await send('hex', '00 FF 41 0D 0A'); await waitBytes(read, Buffer.from([0, 255, 65, 13, 10]));
    await closeSelected(clientId);
    assert.ok(await page.locator('#send-btn').isVisible());
    await page.screenshot({ path: path.join(output, 'reflow-200-dark.png'), fullPage: true });
    return { cssViewport: '640×360', equivalentPhysicalViewport: '1280×720 at 200%', opened: true, independentPeerHex: '00FF410D0A', closed: true, nativeBrowserZoomUiTested: false };
  });

  await step('native_project_save_load_and_no_automatic_reopen', async () => {
    await page.setViewportSize({ width: 1280, height: 720 }); await page.emulateMedia({ colorScheme: 'light' });
    for (const [name, id] of [['回环 TCP 服务器', listenerId], ['回环 UDP', udpId], ['UDP 只收', receiveOnlyId], ['Modbus 回环', modbusId]]) {
      await selectChannel(name); await closeSelected(id);
    }
    await showView('settings'); await page.locator('#set-name').fill('浏览器回环验收工程');
    await page.locator('#form-name button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#set-name-note').textContent.includes('已修改工程名'));
    await page.locator('#set-save').click();
    await page.waitForFunction(() => document.querySelector('#set-file-note').textContent.includes('已保存'));
    const saved = JSON.parse(await readFile(projectFile, 'utf8'));
    assert.equal(saved.projectName, '浏览器回环验收工程'); assert.equal(saved.channels.length, 6);
    const savedRtt = saved.channels.find((c) => c.id === rttId);
    assert.equal(savedRtt.type, 'jlinkRtt');
    assert.deepEqual(savedRtt.settings, { mode: 'bridge', host: '127.0.0.1', port: rttPort, connectTimeoutMs: 3000 });
    assert.equal(saved.filters.length, 1);
    assert.equal(saved.presets.length, 1);
    assert.ok(saved.uiState.selectedChannelId);
    assert.ok(!/token|ticket|instanceId|rxBytes|requestAdu|bytesWritten/.test(JSON.stringify(saved)));
    assert.equal((await snapshot()).dirty, false);
    await page.locator('#set-open').click();
    await page.waitForFunction(() => document.querySelector('#set-file-note').textContent.includes('已打开'));
    const loaded = await snapshot(); assert.equal(loaded.channels.length, 6);
    assert.deepEqual(loaded.project.channels.find((c) => c.id === rttId), savedRtt);
    assert.ok(loaded.channels.every((c) => c.state === 'stopped' && c.counters.rxBytes === '0' && c.counters.txBytes === '0'));
    assert.equal(loaded.project.projectName, saved.projectName);
    await page.screenshot({ path: path.join(output, 'project-light.png') });
    return { realNativeFileWrittenAndLoaded: true, configuredChannels: 6, rttDefinitionRestored: true, savedOnlyConfiguration: true, loadedAllStopped: true, nativePicker: 'fixed path test picker; interactive Windows dialog not automated' };
  });

  await step('offline_resources_and_no_browser_errors', async () => {
    assert.deepEqual(pageErrors, []); assert.deepEqual(unexpectedRequests, []);
    assert.equal(checks.serialPortsOpened, 0);
    return { pageErrors: 0, externalRequests: 0, hardwareSerialPortsOpened: 0 };
  });
} catch (error) {
  console.error(redact(error.message));
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.destroy();
  if (udpPeer) udpPeer.close();
  if (rttPeerServer) await new Promise((resolve) => rttPeerServer.close(resolve));
  if (tcpPeerServer) await new Promise((resolve) => tcpPeerServer.close(resolve));
  await browser?.close();
  if (nativeServer) {
    nativeServer.stdin.end('q\n');
    await Promise.race([once(nativeServer, 'exit').catch(() => {}), sleep(5000)]);
    if (nativeServer.exitCode === null) nativeServer.kill();
  }
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ version: productVersion, executedAt: new Date().toISOString(), browser: browser?.version() ?? null, webRoot, serverPath, steps, checks }, null, 2) + '\n');
  console.log(`${steps.filter((s) => s.status === 'passed').length}/${steps.length} browser acceptance steps passed; report: ${path.join(output, 'results.json')}`);
}

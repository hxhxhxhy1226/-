// File-send behavior tests; no network, browser, hardware, or external packages.
// Run: node --test tests/test_file_send.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fmtBytes, intField } from '../web/util.js';

const source = await readFile(new URL('../web/file-send.js', import.meta.url), 'utf8');
const dataUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
let harnessSequence = 0;
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const success = bytesWritten => ({ ok: true, op: { state: 'succeeded', bytesWritten } });
function pattern(start, length) { return Uint8Array.from({ length }, (_, i) => (start + i) & 255); }
class Element {
  constructor(value = '') { this.value = value; this.disabled = false; this.attributes = new Map(); this.events = new Map(); this.textContent = ''; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(topic, fn) { if (!this.events.has(topic)) this.events.set(topic, []); this.events.get(topic).push(fn); }
  fire(topic) { return Promise.all((this.events.get(topic) || []).map(fn => fn({ target: this }))); }
}
function lazyFile(size, { name = 'lazy.bin', read } = {}) {
  const file = {
    size, name, slices: [], wholeReads: 0, reads: 0,
    arrayBuffer() { file.wholeReads++; throw new Error('Whole-file arrayBuffer is forbidden'); },
    slice(start, end) {
      assert.ok(end > start && end - start <= 4096, 'exactly one bounded non-empty slice is requested');
      file.slices.push([start, end]);
      return { arrayBuffer: async () => {
        file.reads++;
        return read ? await read(start, end, file.reads) : pattern(start, end - start).buffer;
      } };
    },
  };
  return file;
}
async function harness(t, { type = 'tcpClient', autoDelay = true } = {}) {
  const key = `__file_send_test_${++harnessSequence}`;
  const h = {
    elements: new Map(['fs-file', 'fs-size', 'fs-delay', 'fs-start', 'fs-stop', 'fs-progress', 'fs-note'].map(id => [id, new Element()])),
    listeners: new Map(), evaluations: [], sends: [], tasks: [], delays: [], toasts: [], owner: null, posting: null, busy: false,
    createResult: null, projectGeneration: 0, delayEntered: deferred(), sendResult: async bytes => success(bytes.length),
    S: { instanceId: 'instance-a', projectEpoch: 0, sync: 'ready', selectedChannelId: 'a', selectedPeerId: type === 'tcpServer' ? 'peer-1' : null,
      project: { channels: [{ id: 'a', type, settings: { remoteAddress: '127.0.0.1' } }] },
      limits: { maxSendBytes: 1048576, maxUdpDatagramBytes: 65507, maxJsonBodyBytes: 1048576 },
      runtimes: new Map([['a', { state: 'running', modbusBusy: false, peers: [{ peerId: 'peer-1' }] }]]) },
  };
  const get = id => h.elements.get(id);
  get('fs-size').value = '64'; get('fs-delay').value = '0';
  h.on = (topic, fn) => { if (!h.listeners.has(topic)) h.listeners.set(topic, []); h.listeners.get(topic).push(fn); };
  h.emit = (topic, payload) => {
    if (topic === 'project' && payload?.cause === 'load') { h.projectGeneration++; h.S.projectEpoch++; }
    for (const fn of h.listeners.get(topic) || []) fn(payload);
  };
  h.isLocked = () => ['expired', 'nosession', 'shutdown'].includes(h.S.sync);
  const targetNow = () => ({ channelId: h.S.selectedChannelId, peerId: h.S.selectedPeerId });
  h.evaluateTargetBytes = (length, options = {}) => {
    h.evaluations.push({ length, ...options });
    const target = options.target || targetNow();
    const ch = h.S.project.channels.find(c => c.id === target.channelId), rt = h.S.runtimes.get(target.channelId);
    let reason = h.S.sync !== 'ready' ? '事件流尚未同步' : !ch ? '未选择通道' : !rt || rt.state !== 'running' ? '通道未运行'
      : rt.modbusBusy ? 'Modbus 交易进行中' : type === 'tcpServer' && !rt.peers.some(p => p.peerId === target.peerId) ? '请选择连接端'
        : h.busy ? '上一笔发送尚未结束' : h.owner && h.owner !== options.task ? '其他自动发送任务进行中'
          : !length && type !== 'udp' ? '数据为空' : null;
    const max = type === 'udp' ? h.S.limits.maxUdpDatagramBytes : h.S.limits.maxSendBytes;
    if (!reason && length > max) reason = '超过单次上限';
    return { ch, reason };
  };
  h.createSendTask = sourceName => {
    if (h.createResult === 'throw') throw new Error('任务创建失败');
    const target = Object.freeze(targetNow()), instanceId = h.S.instanceId, generation = h.projectGeneration, projectEpoch = h.S.projectEpoch;
    let active = !h.owner && !h.busy && h.createResult !== 'reject', wake = null;
    const task = { source: sourceName, target, reason: active ? null : '其他发送任务尚未结束',
      get active() { return active; },
      stop() {
        const wasActive = active;
        active = false; if (h.owner === task) h.owner = null; wake?.(); wake = null;
        if (wasActive) h.emit('sendBusy', h.busy || !!h.owner?.active);
      },
      valid() {
        const current = targetNow(), rt = h.S.runtimes.get(target.channelId);
        if (active && (current.channelId !== target.channelId || current.peerId !== target.peerId || instanceId !== h.S.instanceId
          || generation !== h.projectGeneration || projectEpoch !== h.S.projectEpoch || h.S.sync !== 'ready' || !rt || rt.state !== 'running' || rt.modbusBusy
          || type === 'tcpServer' && !rt.peers.some(p => p.peerId === target.peerId))) task.stop();
        return active;
      },
      delay(ms) {
        h.delays.push(ms); h.delayEntered.resolve(ms);
        if (!active || autoDelay) return Promise.resolve();
        return new Promise(resolve => { wake = resolve; });
      },
    };
    h.tasks.push(task);
    if (active) { h.owner = task; h.emit('exclusiveSendStart', sourceName); h.emit('sendBusy', true); }
    return task;
  };
  h.sendRawBytes = async (bytes, options) => {
    assert.equal(options.wait, true, 'each file packet awaits its terminal result');
    assert.ok(options.task, 'automatic sends supply their owner task');
    assert.equal(options.task, h.owner, 'file task owns the global automated sender');
    assert.deepEqual(options.target, options.task.target, 'target is the immutable task snapshot');
    const st = h.evaluateTargetBytes(bytes.length, options);
    if (st.reason) return { ok: false, notSubmitted: true, unknown: false, reason: st.reason };
    const entry = { bytes: new Uint8Array(bytes), ...options };
    h.sends.push(entry); h.posting = entry; h.busy = true; h.emit('sendBusy', true);
    try { return await h.sendResult(bytes, options, h.sends.length); }
    finally { h.posting = null; h.busy = false; h.emit('sendBusy', !!h.owner?.active); }
  };
  h.fmtBytes = fmtBytes; h.intField = intField;
  h.onFrame = fn => () => fn(); h.toast = text => h.toasts.push(text);
  globalThis[key] = h;
  const ref = `const H = globalThis[${JSON.stringify(key)}];`;
  // Import the unchanged production body, replacing only its three dependency URLs
  // with per-test sender/state/DOM mocks. No experimental Node flags are needed.
  const util = dataUrl(`${ref} export const $ = id => H.elements.get(id); export const fmtBytes = H.fmtBytes;
    export const intField = H.intField; export const onFrame = H.onFrame; export const toast = H.toast;`);
  const state = dataUrl(`${ref} export const S = H.S; export const on = H.on; export const isLocked = H.isLocked;`);
  const sender = dataUrl(`${ref} export const evaluateTargetBytes = H.evaluateTargetBytes;
    export const createSendTask = H.createSendTask; export const sendRawBytes = H.sendRawBytes;`);
  h.module = await import(dataUrl(source.replace("'./util.js'", JSON.stringify(util)).replace("'./state.js'", JSON.stringify(state)).replace("'./sendbar.js'", JSON.stringify(sender))));
  h.module.initFileSend();
  h.get = get; h.start = () => get('fs-start').fire('click'); h.progress = () => h.module.getFileSendProgress();
  h.choose = async file => { get('fs-file').files = file ? [file] : []; await get('fs-file').fire('change'); };
  t.after(() => { h.module.stopFileSend(); delete globalThis[key]; });
  return h;
}

await test('file selection is metadata-only; 150 bytes stream lazily as 64 + 64 + 22', async t => {
  const h = await harness(t), file = lazyFile(150), firstResult = deferred(), firstAccepted = deferred();
  await h.choose(file);
  assert.equal(file.wholeReads, 0); assert.equal(file.slices.length, 0);
  h.sendResult = async (bytes, _, number) => { if (number === 1) { firstAccepted.resolve(); return await firstResult.promise; } return success(bytes.length); };
  const run = h.start(); await firstAccepted.promise;
  assert.deepEqual(file.slices, [[0, 64]], 'no next slice is read before the previous operation completes');
  assert.equal(h.progress().confirmed, 0); assert.equal(h.progress().pending, true);
  assert.equal(h.get('fs-file').disabled, true);
  firstResult.resolve(success(64)); await run;
  assert.deepEqual(file.slices, [[0, 64], [64, 128], [128, 150]]);
  assert.deepEqual(h.sends.map(x => x.bytes.length), [64, 64, 22]);
  assert.deepEqual(Buffer.concat(h.sends.map(x => Buffer.from(x.bytes))), Buffer.from(pattern(0, 150)));
  assert.deepEqual(h.progress(), { total: 150, confirmed: 150, unknown: false, completedPackets: 3, totalPackets: 3, packet: 3, active: false, pending: false });
  assert.equal(h.get('fs-progress').value, 150); assert.equal(h.get('fs-progress').max, 150);
  assert.match(h.get('fs-progress').getAttribute('aria-valuetext'), /已确认写出 150 \/ 150 字节/);
  assert.match(h.get('fs-note').textContent, /文件发送完成/);
  assert.equal(h.get('fs-start').disabled, false); assert.equal(h.get('fs-file').disabled, false);
  assert.equal(file.wholeReads, 0); assert.equal(h.owner, null); assert.equal(h.busy, false);
  assert.ok(h.evaluations.filter(x => x.task).every(x => x.task === h.tasks[0]));
});

await test('native File slices are used, and the byte adapter copies its immutable input', async t => {
  const h = await harness(t), bytes = pattern(0, 150);
  const file = new File([bytes], 'native.bin');
  file.arrayBuffer = () => { throw new Error('The full File must never be read'); };
  await h.choose(file); await h.start();
  assert.deepEqual(Buffer.concat(h.sends.map(x => Buffer.from(x.bytes))), Buffer.from(bytes));
  h.sends.length = 0;
  const original = pattern(0, 80), expected = new Uint8Array(original);
  assert.equal(h.module.setSelectedFileBytes('snapshot.bin', original).ok, true);
  original.fill(255); await h.start();
  assert.deepEqual(Buffer.concat(h.sends.map(x => Buffer.from(x.bytes))), Buffer.from(expected));
});

await test('all seven allowed packet sizes preserve boundaries and the final tail', async t => {
  for (const size of [64, 128, 256, 512, 1024, 2048, 4096]) {
    await t.test(String(size), async child => {
      const h = await harness(child), file = lazyFile(size * 2 + 7);
      h.get('fs-size').value = String(size); await h.choose(file); await h.start();
      assert.deepEqual(h.sends.map(x => x.bytes.length), [size, size, 7]);
      assert.equal(h.progress().confirmed, file.size); assert.equal(file.wholeReads, 0);
    });
  }
});

await test('16 MiB at 64 bytes is O(1) lazy state, not 262144 prebuilt packets', async t => {
  const h = await harness(t), entered = deferred(), result = deferred(), file = lazyFile(h.module.MAX_FILE_SEND_BYTES);
  await h.choose(file); assert.equal(file.slices.length, 0);
  h.sendResult = async () => { entered.resolve(); return await result.promise; };
  const run = h.start(); await entered.promise;
  assert.equal(h.progress().totalPackets, 262144);
  assert.equal(file.slices.length, 1); assert.equal(file.reads, 1); assert.equal(file.wholeReads, 0);
  h.module.stopFileSend(); result.resolve(success(64)); await run;
  assert.equal(file.slices.length, 1); assert.equal(h.progress().confirmed, 64); assert.equal(h.progress().active, false);
});

await test('empty files are refused even on UDP, and size/shape errors clear a previous selection', async t => {
  const h = await harness(t, { type: 'udp' });
  assert.equal(h.evaluateTargetBytes(0).reason, null, 'the public UDP sender can still send an explicitly empty datagram');
  for (const file of [lazyFile(0), lazyFile(h.module.MAX_FILE_SEND_BYTES + 1), lazyFile(-1), lazyFile(NaN), { size: 2, name: 'bad.bin' }]) {
    h.module.setSelectedFileBytes('prior.bin', new Uint8Array([1]));
    await h.choose(file); await h.start();
    assert.equal(h.sends.length, 0); assert.equal(h.get('fs-start').disabled, true);
    assert.equal(h.progress().total, 0); assert.equal(file.wholeReads || 0, 0);
  }
  assert.ok(h.module.setSelectedFileBytes('empty.bin', new Uint8Array(0)).error);
  assert.ok(h.module.setSelectedFileBytes('invalid.bin', []).error);
  assert.ok(h.module.setSelectedFileBytes('large.bin', new Uint8Array(h.module.MAX_FILE_SEND_BYTES + 1)).error);
  assert.equal(h.sends.length, 0);
  await h.choose(null); assert.match(h.get('fs-note').textContent, /非空文件/);
});

await test('invalid packet sizes and delays are errors, never silently defaulted', async t => {
  const h = await harness(t), file = lazyFile(130); await h.choose(file);
  for (const bad of ['', '0', '63', '65', '1025', '4097', '-64', '1.5', '1e3', '0x100', '1024junk', 'Infinity', 'NaN']) {
    h.get('fs-size').value = bad; await h.get('fs-size').fire('change'); await h.start();
    assert.equal(h.get('fs-size').getAttribute('aria-invalid'), 'true', `size ${JSON.stringify(bad)}`);
    assert.equal(h.get('fs-start').disabled, true); assert.equal(h.tasks.length, 0); assert.equal(file.slices.length, 0);
    assert.match(h.get('fs-note').textContent, /每包字节数/);
  }
  h.get('fs-size').value = '64'; await h.get('fs-size').fire('change');
  for (const bad of ['', '-1', '5001', '0.5', '1e3', '10junk', 'Infinity', 'NaN']) {
    h.get('fs-delay').value = bad; await h.get('fs-delay').fire('input'); await h.start();
    assert.equal(h.get('fs-delay').getAttribute('aria-invalid'), 'true', `delay ${JSON.stringify(bad)}`);
    assert.equal(h.get('fs-start').disabled, true); assert.equal(h.tasks.length, 0); assert.equal(file.slices.length, 0);
    assert.match(h.get('fs-note').textContent, /包间延时/);
  }
  h.get('fs-delay').value = '5000'; await h.get('fs-delay').fire('input'); await h.start();
  assert.equal(h.get('fs-size').getAttribute('aria-invalid'), 'false'); assert.equal(h.get('fs-delay').getAttribute('aria-invalid'), 'false');
  assert.deepEqual(h.delays, [5000, 5000]); assert.equal(h.progress().confirmed, 130);
});

await test('UDP packets respect a smaller advertised datagram limit', async t => {
  const h = await harness(t, { type: 'udp' }), file = lazyFile(70);
  h.S.limits.maxUdpDatagramBytes = 32; await h.choose(file);
  assert.equal(h.get('fs-start').disabled, false);
  await h.start(); assert.deepEqual(h.sends.map(x => x.bytes.length), [32, 32, 6]);
  assert.equal(h.progress().confirmed, 70);
});

await test('stop during a read allows a new task; late old read/finally cannot touch it', async t => {
  for (const rejectOldRead of [false, true]) {
    await t.test(rejectOldRead ? 'late rejection' : 'late completion', async child => {
      const h = await harness(child), oldRead = deferred(), oldEntered = deferred(), newRead = deferred(), newEntered = deferred();
      const oldFile = lazyFile(128, { name: 'old.bin', read: async () => { oldEntered.resolve(); return await oldRead.promise; } });
      const newFile = lazyFile(20, { name: 'new.bin', read: async () => { newEntered.resolve(); return await newRead.promise; } });
      await h.choose(oldFile); const oldRun = h.start(); await oldEntered.promise;
      h.module.stopFileSend(); assert.equal(h.progress().active, false); assert.equal(h.get('fs-start').disabled, false);
      await h.choose(newFile); const newRun = h.start(); await newEntered.promise;
      const newTask = h.tasks[1], note = h.get('fs-note').textContent, state = h.progress();
      if (rejectOldRead) oldRead.reject(new Error('late old read error')); else oldRead.resolve(pattern(0, 64).buffer);
      await oldRun;
      assert.equal(h.owner, newTask); assert.equal(newTask.active, true); assert.deepEqual(h.progress(), state);
      assert.equal(h.get('fs-note').textContent, note); assert.equal(h.sends.length, 0);
      newRead.resolve(pattern(0, 20).buffer); await newRun;
      assert.equal(h.sends.length, 1); assert.equal(h.progress().confirmed, 20);
      assert.match(h.get('fs-note').textContent, /new\.bin/); assert.doesNotMatch(h.get('fs-note').textContent, /old read/);
    });
  }
});

await test('replacing a reading file installs the new selection before busy-release listeners start it', async t => {
  const h = await harness(t), oldRead = deferred(), oldEntered = deferred(), newRead = deferred(), newEntered = deferred();
  const oldFile = lazyFile(128, { name: 'old.bin', read: async () => { oldEntered.resolve(); return await oldRead.promise; } });
  const newFile = lazyFile(20, { name: 'new.bin', read: async () => { newEntered.resolve(); return await newRead.promise; } });
  await h.choose(oldFile); const oldRun = h.start(); await oldEntered.promise;
  let newRun;
  h.on('sendBusy', busy => { if (!busy && !newRun) newRun = h.start(); });
  await h.choose(newFile); await newEntered.promise;
  assert.equal(h.progress().total, 20); assert.equal(h.progress().active, true); assert.equal(h.owner, h.tasks[1]);
  oldRead.resolve(pattern(0, 64).buffer); await oldRun;
  assert.equal(h.progress().active, true); assert.match(h.get('fs-note').textContent, /new\.bin/);
  newRead.resolve(pattern(0, 20).buffer); await newRun;
  assert.equal(h.progress().confirmed, 20); assert.equal(h.sends.length, 1);
});

await test('load advances its context barrier before stopping and waking a new task', async t => {
  const h = await harness(t), oldRead = deferred(), oldEntered = deferred(), newAccepted = deferred(), newResult = deferred();
  await h.choose(lazyFile(128, { name: 'old.bin', read: async () => { oldEntered.resolve(); return await oldRead.promise; } }));
  const oldRun = h.start(); await oldEntered.promise;
  h.sendResult = async () => { newAccepted.resolve(); return await newResult.promise; };
  let newRun;
  h.on('sendBusy', busy => {
    if (!busy && !newRun) { h.module.setSelectedFileBytes('new-project.bin', new Uint8Array(20)); newRun = h.start(); }
  });
  h.emit('project', { cause: 'load' }); await newAccepted.promise;
  oldRead.resolve(pattern(0, 64).buffer); await oldRun;
  assert.equal(h.progress().active, true); assert.equal(h.progress().total, 20); assert.equal(h.owner, h.tasks[1]);
  assert.match(h.get('fs-note').textContent, /new-project\.bin/);
  newResult.resolve(success(20)); await newRun;
  assert.equal(h.progress().confirmed, 20); assert.equal(h.sends.length, 1);
});

await test('direct project/backend epoch changes guard old reads and old write results', async t => {
  for (const stamp of ['projectEpoch', 'instanceId']) for (const phase of ['read', 'write']) {
    await t.test(`${stamp} during ${phase}`, async child => {
      const h = await harness(child), gate = deferred(), entered = deferred();
      const file = lazyFile(128, phase === 'read' ? { read: async () => { entered.resolve(); return await gate.promise; } } : {});
      if (phase === 'write') h.sendResult = async () => { entered.resolve(); return await gate.promise; };
      await h.choose(file); const run = h.start(); await entered.promise;
      if (stamp === 'projectEpoch') h.S.projectEpoch++; else h.S.instanceId = 'new-backend';
      h.get('fs-note').textContent = 'new context owns this note';
      gate.resolve(phase === 'read' ? pattern(0, 64).buffer : success(64)); await run;
      assert.equal(h.get('fs-note').textContent, 'new context owns this note'); assert.equal(h.progress().confirmed, 0);
      assert.equal(h.progress().active, false); assert.equal(file.slices.length, 1);
      assert.equal(h.sends.length, phase === 'read' ? 0 : 1); assert.equal(h.owner, null);
    });
  }
});

await test('stop waits for an accepted packet and credits its result without submitting another', async t => {
  const h = await harness(t), accepted = deferred(), result = deferred(), file = lazyFile(150);
  h.sendResult = async () => { accepted.resolve(); return await result.promise; };
  await h.choose(file); const run = h.start(); await accepted.promise;
  h.module.stopFileSend();
  assert.equal(h.progress().active, false); assert.equal(h.progress().pending, true); assert.equal(h.progress().confirmed, 0);
  assert.equal(h.get('fs-start').disabled, true); assert.equal(h.get('fs-file').disabled, false);
  assert.match(h.get('fs-note').textContent, /结果待确认/);
  await h.start(); assert.equal(h.sends.length, 1);
  result.resolve(success(64)); await run;
  assert.equal(h.progress().confirmed, 64); assert.equal(h.progress().completedPackets, 1); assert.equal(h.progress().pending, false);
  assert.equal(file.slices.length, 1); assert.match(h.get('fs-note').textContent, /已停止文件发送/);
  assert.doesNotMatch(h.get('fs-note').textContent, /文件发送完成|正在发送/);
  assert.equal(h.get('fs-start').disabled, false); assert.equal(h.busy, false);
});

await test('new selection plus busy-release reentrancy protects against an old result/finally', async t => {
  const h = await harness(t), firstAccepted = deferred(), firstResult = deferred(), secondAccepted = deferred(), secondResult = deferred();
  h.sendResult = async (_, __, number) => {
    if (number === 1) { firstAccepted.resolve(); return await firstResult.promise; }
    secondAccepted.resolve(); return await secondResult.promise;
  };
  await h.choose(lazyFile(150, { name: 'old.bin' })); const oldRun = h.start(); await firstAccepted.promise;
  await h.choose(lazyFile(20, { name: 'new.bin' }));
  assert.equal(h.progress().total, 20); assert.equal(h.progress().confirmed, 0); assert.equal(h.get('fs-start').disabled, true);
  let newRun;
  h.on('sendBusy', busy => { if (!busy && !newRun) newRun = h.start(); });
  firstResult.resolve(success(64)); await secondAccepted.promise; await oldRun;
  assert.equal(h.progress().active, true); assert.equal(h.progress().total, 20); assert.equal(h.progress().confirmed, 0);
  assert.equal(h.owner, h.tasks[1]); assert.match(h.get('fs-note').textContent, /new\.bin/);
  secondResult.resolve(success(20)); await newRun;
  assert.equal(h.progress().confirmed, 20); assert.equal(h.progress().unknown, false); assert.equal(h.get('fs-start').disabled, false);
});

await test('stop during the inter-packet delay cancels its wake and avoids read-ahead', async t => {
  const h = await harness(t, { autoDelay: false }), file = lazyFile(150);
  h.get('fs-delay').value = '10'; await h.choose(file); const run = h.start(); await h.delayEntered.promise;
  assert.equal(h.progress().confirmed, 64); assert.equal(file.slices.length, 1);
  h.module.stopFileSend(); await run;
  assert.equal(h.sends.length, 1); assert.equal(file.slices.length, 1); assert.equal(h.progress().active, false);
  assert.match(h.get('fs-note').textContent, /已停止文件发送/); assert.equal(h.get('fs-start').disabled, false);
});

await test('file, target, packet size, and delay remain immutable during a running task', async t => {
  const h = await harness(t), entered = deferred(), result = deferred(), file = lazyFile(150);
  h.get('fs-delay').value = '10'; await h.choose(file);
  h.sendResult = async (bytes, _, number) => { if (number === 1) { entered.resolve(); return await result.promise; } return success(bytes.length); };
  const run = h.start(); await entered.promise;
  h.get('fs-size').value = '4096'; h.get('fs-delay').value = '5000';
  await h.get('fs-size').fire('change'); await h.get('fs-delay').fire('input');
  result.resolve(success(64)); await run;
  assert.deepEqual(h.sends.map(x => x.bytes.length), [64, 64, 22]); assert.deepEqual(h.delays, [10, 10]);
  assert.ok(h.sends.every(x => x.target.channelId === 'a' && x.task === h.tasks[0]));
});

await test('known partial/failed writes stop immediately, never retry, and retain the lower bound', async t => {
  for (const [label, response, confirmed] of [
    ['partial success', success(20), 20],
    ['failed partial', { ok: false, reason: 'device gone', op: { state: 'failed', bytesWritten: 20 } }, 20],
    ['failed zero', { ok: false, reason: 'write failed', op: { state: 'failed', bytesWritten: 0 } }, 0],
    ['known pre-submit refusal', { ok: false, reason: 'busy', notSubmitted: true, unknown: false }, 0],
  ]) {
    await t.test(label, async child => {
      const h = await harness(child), file = lazyFile(150); await h.choose(file); h.sendResult = async () => response;
      await h.start(); assert.equal(h.sends.length, 1); assert.equal(file.slices.length, 1);
      assert.equal(h.progress().confirmed, confirmed); assert.equal(h.progress().unknown, false); assert.equal(h.progress().active, false);
      assert.match(h.get('fs-note').textContent, /文件发送中断.*未自动重发/);
      assert.doesNotMatch(h.get('fs-note').textContent, /文件发送完成/); assert.equal(h.get('fs-start').disabled, false);
    });
  }
});

await test('null/undefined/invalid write counts never fabricate success or advance future packets', async t => {
  for (const [label, response] of [
    ['successful null', success(null)], ['successful missing', { ok: true, op: { state: 'succeeded' } }],
    ['missing operation', { ok: false, unknown: true, reason: 'unknown result' }],
    ['failed null', { ok: false, op: { state: 'failed', bytesWritten: null }, reason: 'device gone' }],
    ['do not fall back to result bytes', { ok: true, op: { state: 'succeeded', bytesWritten: null, result: { bytesWritten: 64 } } }],
    ...[-1, 65, 1.5, NaN, Infinity, '', 'bad'].map(value => [`invalid ${String(value)}`, success(value)]),
  ]) {
    await t.test(label, async child => {
      const h = await harness(child), file = lazyFile(200); await h.choose(file);
      h.sendResult = async (bytes, _, number) => number === 1 ? success(bytes.length) : response;
      await h.start(); assert.equal(h.sends.length, 2); assert.equal(file.slices.length, 2);
      assert.equal(h.progress().confirmed, 64); assert.equal(h.progress().unknown, true); assert.equal(h.progress().completedPackets, 1);
      assert.equal(h.get('fs-progress').value, 64); assert.match(h.get('fs-progress').getAttribute('aria-valuetext'), /已知下限，存在未知结果/);
      assert.match(h.get('fs-note').textContent, /写出字节数未知.*至少已确认写出 64.*未自动重发/);
      assert.doesNotMatch(h.get('fs-note').textContent, /文件发送完成/); assert.equal(h.busy, false);
    });
  }
});

await test('read errors and unexpected send errors restore busy UI without retries', async t => {
  await t.test('read rejection', async child => {
    const h = await harness(child), file = lazyFile(128, { read: async () => { throw new Error('read failure'); } });
    await h.choose(file); await h.start();
    assert.equal(h.sends.length, 0); assert.equal(file.slices.length, 1); assert.equal(h.progress().unknown, false);
    assert.match(h.get('fs-note').textContent, /读取本地文件失败.*read failure/); assert.equal(h.get('fs-start').disabled, false);
  });
  await t.test('short slice', async child => {
    const h = await harness(child), file = lazyFile(128, { read: async () => new ArrayBuffer(5) });
    await h.choose(file); await h.start(); assert.equal(h.sends.length, 0);
    assert.match(h.get('fs-note').textContent, /分片读取长度不符/); assert.equal(h.progress().confirmed, 0);
  });
  await t.test('sender rejection after entry', async child => {
    const h = await harness(child), file = lazyFile(128); h.sendResult = async () => { throw new Error('unexpected sender error'); };
    await h.choose(file); await h.start();
    assert.equal(h.sends.length, 1); assert.equal(h.progress().unknown, true); assert.equal(h.progress().confirmed, 0);
    assert.match(h.get('fs-note').textContent, /写入结果未知.*unexpected sender error/); assert.equal(h.get('fs-start').disabled, false);
    assert.equal(h.owner, null); assert.equal(h.busy, false);
  });
});

await test('lifecycle events stop before another packet and stale results cannot overwrite context', async t => {
  const cases = [
    ['selection', h => { h.S.selectedChannelId = 'b'; h.emit('selection', 'b'); }],
    ['peerSelect', h => { h.S.selectedPeerId = 'peer-2'; h.emit('peerSelect', 'peer-2'); }],
    ['gap', h => h.emit('gap')],
    ['sync', h => { h.S.sync = 'syncing'; h.emit('sync', 'syncing'); }],
    ['load', h => h.emit('project', { cause: 'load' })],
  ];
  for (const [label, trigger] of cases) {
    await t.test(label, async child => {
      const h = await harness(child), entered = deferred(), result = deferred(), file = lazyFile(150);
      h.sendResult = async () => { entered.resolve(); return await result.promise; };
      await h.choose(file); const run = h.start(); await entered.promise;
      trigger(h); const note = h.get('fs-note').textContent, state = h.progress();
      assert.equal(state.active, false); assert.equal(state.unknown, true, 'detached accepted operation has an unknown contribution in this context');
      result.resolve(success(64)); await run;
      assert.equal(file.slices.length, 1); assert.equal(h.sends.length, 1); assert.deepEqual(h.progress(), state);
      assert.equal(h.get('fs-note').textContent, note); assert.equal(h.progress().confirmed, 0);
    });
  }
  for (const [label, trigger] of [
    ['runtime disconnect', h => { h.S.runtimes.get('a').state = 'stopped'; h.emit('runtime', 'a'); }],
    ['modbus busy', h => { h.S.runtimes.get('a').modbusBusy = true; h.emit('runtime', 'a'); }],
    ['peer disconnect', h => { h.S.runtimes.get('a').peers = []; h.emit('peer', { channelId: 'a', peerId: 'peer-1' }); }],
    ['exclusive owner', h => h.emit('exclusiveSendStart', 'multi')],
    ['mode switch', h => h.emit('sendMode', 'single')],
  ]) {
    await t.test(label, async child => {
      const h = await harness(child, { type: 'tcpServer', autoDelay: false }), file = lazyFile(150);
      h.get('fs-delay').value = '10'; await h.choose(file); const run = h.start(); await h.delayEntered.promise;
      trigger(h); await run; assert.equal(file.slices.length, 1); assert.equal(h.sends.length, 1);
      assert.equal(h.progress().active, false); assert.equal(h.progress().confirmed, 64);
    });
  }
});

await test('runtime invalidation after read prevents submission, even without an event', async t => {
  const h = await harness(t), read = deferred(), entered = deferred();
  await h.choose(lazyFile(128, { read: async () => { entered.resolve(); return await read.promise; } }));
  const run = h.start(); await entered.promise; h.S.runtimes.get('a').state = 'stopped';
  read.resolve(pattern(0, 64).buffer); await run; assert.equal(h.sends.length, 0);
  assert.equal(h.progress().confirmed, 0); assert.equal(h.progress().active, false);
});

await test('sendBusy alone refreshes gating; invalid task creation and repeated init stay safe', async t => {
  const h = await harness(t); await h.choose(lazyFile(10));
  h.module.initFileSend(); assert.equal(h.get('fs-start').events.get('click').length, 1);
  for (const topic of ['sendBusy', 'runtime', 'selection', 'peerSelect', 'peer', 'gap', 'sync', 'project', 'exclusiveSendStart']) assert.ok(h.listeners.has(topic), topic);
  h.busy = true; h.emit('sendBusy', true); assert.equal(h.get('fs-start').disabled, true);
  await h.start(); assert.equal(h.sends.length, 0); assert.equal(h.tasks.length, 0);
  h.busy = false; h.emit('sendBusy', false); assert.equal(h.get('fs-start').disabled, false);
  h.createResult = 'reject'; await h.start(); assert.match(h.get('fs-note').textContent, /其他发送任务尚未结束/);
  assert.equal(h.progress().active, false); assert.equal(h.sends.length, 0);
  h.createResult = 'throw'; await h.start(); assert.match(h.get('fs-note').textContent, /任务创建失败/);
  h.createResult = null; await h.start(); assert.equal(h.sends.length, 1); assert.equal(h.progress().confirmed, 10);
  assert.equal(h.get('fs-start').disabled, false); assert.equal(h.get('fs-stop').disabled, true);
});

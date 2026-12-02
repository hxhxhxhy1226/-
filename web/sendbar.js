// sendbar.js: 发送栏 (ARCHITECTURE.md 传输与字节规则, docs/API.md §7, §13). The page
// decodes Hex / UTF-8 text / Base64 itself, previews the final bytes and always posts
// them as base64. 202 shows 已排队; a result appears only once the operation is
// terminal, and only as "本地已写 N 字节". Nothing is resent automatically.
import { $, option, parseHex, parseBase64, utf8, bytesToB64, toHex, jsonBytes, onFrame } from './util.js';
import { api, seg, errorText } from './api.js';
import { S, on, select, sendLock, channelById, runtime, isLocked } from './state.js';
import { DISABLED, channelName, hostPort } from './labels.js';
import { track, writtenText } from './ops.js';
import { selectedPeer } from './channels.js';

const NEWLINE = { '': '', crlf: '\r\n', lf: '\n', cr: '\r' };
const PLACEHOLDER = {
  hex: 'Hex 字节，例如 01 03 00 00 00 02（Ctrl+Enter 发送）',
  text: 'UTF-8 文本，例如 help（Ctrl+Enter 发送，Alt+↑/↓ 翻阅历史）',
  base64: '标准 Base64，例如 AQMA（Ctrl+Enter 发送）',
};
const PREVIEW_BYTES = 64;
const MAX_HISTORY = 30;
const results = new Map(); // channelId -> text of the last send result
const history = [];        // recent submitted payloads ({encoding, newline, data})
let historyIndex = -1;
let draft = null;
let posting = false;

const encoding = () => (document.querySelector('input[name="send-enc"]:checked') || {}).value || 'hex';
const presets = () => (S.project && S.project.presets) || [];

function decode() {
  const text = $('send-data').value;
  const enc = encoding();
  if (enc === 'hex') return parseHex(text);
  if (enc === 'base64') return parseBase64(text.trim());
  return { bytes: utf8(text + (NEWLINE[$('send-newline').value] || '')) };
}

// Disabled reasons in API.md §13 order, then input problems. Builds no request body.
function evaluate() {
  const input = decode();
  const ch = channelById(S.selectedChannelId);
  const no = (reason) => ({ input, ch, reason });
  const lock = sendLock();
  if (lock) return no(lock);
  if (!ch) return no(DISABLED.noChannel);
  if (!(S.capabilities.rawSend || {})[ch.type]) return no(DISABLED.unsupported);
  const rt = runtime(ch.id);
  if (!rt || rt.state !== 'running') return no(DISABLED.notRunning);
  const peerId = ch.type === 'tcpServer' ? selectedPeer(ch.id) : null;
  if (ch.type === 'tcpServer' && !peerId) return no(DISABLED.needPeer);
  if (ch.type === 'udp' && !ch.settings.remoteAddress) return no(DISABLED.noRemote);
  if (rt.modbusBusy) return no(DISABLED.modbusBusy);
  if (posting) return no('正在提交');
  if (input.error) return no('输入有误');
  const n = input.bytes.length;
  if (n === 0 && ch.type !== 'udp') return no('数据为空');
  const max = ch.type === 'udp' ? S.limits.maxUdpDatagramBytes : S.limits.maxSendBytes;
  if (max && n > max) return no(`超过单次上限 ${max} 字节`);
  const shell = peerId ? { encoding: 'base64', data: '', peerId } : { encoding: 'base64', data: '' };
  const bodyBytes = jsonBytes(shell) + 4 * Math.ceil(n / 3);
  if (S.limits.maxJsonBodyBytes && bodyBytes > S.limits.maxJsonBodyBytes) return no('编码后请求体超过 1 MiB，请分批发送');
  return { input, ch, shell, reason: null };
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

const refresh = onFrame(() => {
  const st = evaluate();
  const enc = encoding();
  const inputNode = $('send-data');
  const ph = PLACEHOLDER[enc] || PLACEHOLDER.hex;
  if (inputNode.placeholder !== ph) inputNode.placeholder = ph;
  const p = $('send-preview');
  const b = st.input.bytes;
  p.classList.toggle('bad', !!st.input.error);
  setText(p, st.input.error ? `✕ ${st.input.error}，不会发送任何字节`
    : `最终 ${b.length} 字节：${b.length ? toHex(b, PREVIEW_BYTES) + (b.length > PREVIEW_BYTES ? ' …' : '') : '（空）'}`);
  $('send-btn').setAttribute('aria-disabled', String(!!st.reason));
  const r = $('send-reason');
  r.hidden = !st.reason;
  setText(r, st.reason ? `⊘ 不可发送：${st.reason}` : '');
  $('send-newline').disabled = enc !== 'text' || isLocked();
  setText($('send-result'), results.get(S.selectedChannelId) || '');
});

function setResult(channelId, text) {
  results.set(channelId, text);
  refresh();
}

function resultText(op) {
  if (!op) return '结果未知（未自动重发）';
  const r = op.result || {};
  const to = r.peerId ? ` → ${r.peerId}` : r.remoteAddress ? ` → ${hostPort(r.remoteAddress, r.remotePort)}` : '';
  if (op.state === 'succeeded') return `✓ ${writtenText(op)}${to}`;
  if (op.state === 'cancelled') return `已取消（${writtenText(op)}，未自动重发）`;
  return `✕ 发送失败：${(op.error && op.error.message) || '未知错误'}（${writtenText(op)}，未自动重发）`;
}

function recordHistory(enc, newline, data) {
  if (!data) return;
  const top = history[history.length - 1];
  if (!top || top.encoding !== enc || top.newline !== newline || top.data !== data) {
    history.push({ encoding: enc, newline, data });
    if (history.length > MAX_HISTORY) history.shift();
  }
  historyIndex = -1;
  draft = null;
}

function applyHistoryEntry(entry) {
  const enc = ['hex', 'base64', 'text'].includes(entry.encoding) ? entry.encoding : 'hex';
  const radio = document.querySelector(`input[name="send-enc"][value="${enc}"]`);
  if (radio) radio.checked = true;
  $('send-newline').value = entry.newline || '';
  $('send-data').value = entry.data || '';
  refresh();
}

function stepHistory(delta) {
  if (!history.length) return;
  if (historyIndex === -1) {
    if (delta > 0) return;
    draft = { encoding: encoding(), newline: $('send-newline').value, data: $('send-data').value };
    historyIndex = history.length - 1;
  } else {
    historyIndex += delta;
  }
  if (historyIndex < 0) historyIndex = 0;
  if (historyIndex >= history.length) {
    historyIndex = -1;
    if (draft) applyHistoryEntry(draft);
    draft = null;
    return;
  }
  applyHistoryEntry(history[historyIndex]);
}

async function send() {
  const st = evaluate();
  if (st.reason) return; // the reason is shown next to the button
  const { ch } = st;
  recordHistory(encoding(), $('send-newline').value, $('send-data').value);
  const body = { ...st.shell, data: bytesToB64(st.input.bytes) };
  posting = true;
  setResult(ch.id, '正在提交…');
  try {
    const { status, data } = await api('POST', `/channels/${seg(ch.id)}/send`, body);
    if (status === 202) setResult(ch.id, '已排队');
    track(data.operation, (op) => setResult(ch.id, resultText(op)));
  } catch (e) {
    setResult(ch.id, e.status === 0 ? `结果未知：${errorText(e)}（未自动重发）` : `✕ 未发送：${errorText(e)}`);
  } finally {
    posting = false;
    refresh();
  }
}

function renderPresets() {
  const sel = $('send-preset');
  const list = presets();
  const label = (p) => {
    const ch = p.channelId ? channelById(p.channelId) : null;
    return ch ? `${p.name} · ${channelName(ch)}` : p.name;
  };
  sel.replaceChildren(option('', list.length ? '填入预设…' : '（无预设）'), ...list.map((p) => option(p.id, label(p))));
  sel.disabled = !list.length || isLocked();
}

// Fill the send bar from a preset; nothing is sent.
export function fillSendbar(p) {
  if (p.channelId && channelById(p.channelId)) select(p.channelId);
  const enc = ['hex', 'base64', 'text'].includes(p.encoding) ? p.encoding : 'hex';
  document.querySelector(`input[name="send-enc"][value="${enc}"]`).checked = true;
  $('send-data').value = p.data;
  $('send-newline').value = '';
  refresh();
  $('send-data').focus();
}

export function initSendbar() {
  for (const r of document.querySelectorAll('input[name="send-enc"]')) r.addEventListener('change', refresh);
  $('send-newline').addEventListener('change', refresh);
  $('send-data').addEventListener('input', () => { historyIndex = -1; draft = null; refresh(); });
  $('send-data').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); send(); }
    else if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); stepHistory(-1); }
    else if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); stepHistory(1); }
  });
  $('send-btn').addEventListener('click', send);
  $('send-preset').addEventListener('change', (e) => {
    const p = presets().find((x) => x.id === e.target.value);
    e.target.value = '';
    if (p) fillSendbar(p);
  });
  for (const t of ['selection', 'runtime', 'sync', 'peerSelect']) on(t, refresh);
  on('project', () => { renderPresets(); refresh(); });
  renderPresets();
  refresh();
}

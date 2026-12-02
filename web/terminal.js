// terminal.js: 终端报文视图 (ARCHITECTURE.md #ui 终端与分析). A ring keeps the newest
// 2000 rows (data, peer and line events, notices) and the DOM never holds more.
// Pausing, clearing and filtering change only the view: capture continues and no device
// data is cleared. Rows leaving the ring, a user clear and an event gap each get their
// own notice.
import { $, el, fmtTime, toHex, textView, b64ToBytes, onFrame, option } from './util.js';
import { on, channels, channelById, runtime } from './state.js';
import { channelName, hostPort, LINE_ERROR_TEXT } from './labels.js';

const VIEW_ROWS = 2000;      // limits.viewRows
const MAX_ROW_BYTES = 4096;  // bytes rendered per row; the row says when more arrived
const GAP_REASON = {
  history_evicted: '历史已淘汰', client_too_slow: '页面接收过慢', instance_changed: '后端已重启',
  invalid_cursor: '续接游标无效', sequence_gap: '事件序号不连续', resync_required: '需要重新同步',
};

let ring = [];          // oldest first
let ringHead = 0;       // avoids O(N) Array.shift() on bursts
let pending = [];       // entries not yet in the DOM
let expiredNodes = [];  // evicted DOM nodes removed in the next animation frame
let evicted = 0;        // data/event rows pushed out of the ring since the last clear
let pausedAdded = 0;
let paused = false;
let follow = true;      // keep the newest row in view; cleared when the user scrolls up, set again at the bottom
let view = 'auto';      // RTT log text and other channels' Hex can share the same timeline
let filter = { channelId: '', direction: '', query: '' };
let list = null;
const rttStreams = new Map(); // channelId -> per-direction decoders for this connection

const nowUs = () => BigInt(Date.now()) * 1000n;
const reasonText = (r) => (r && typeof r === 'object' ? r.message || r.code : r) || '';
const flush = onFrame(() => render(false));
const noteFlush = onFrame(notes);

function push(entry) {
  ring.push(entry);
  if (ring.length - ringHead > VIEW_ROWS) {
    const old = ring[ringHead++];
    old.gone = true;
    if (old.node && !paused) {
      expiredNodes.push(old.node);
      old.node = null;
    }
    if (old.kind !== 'notice') evicted++;
    if (ringHead >= VIEW_ROWS) {
      ring = ring.slice(ringHead);
      ringHead = 0;
    }
  }
  if (paused) {
    if (entry.kind !== 'notice') pausedAdded++;
  } else {
    pending.push(entry);
    if (pending.length > VIEW_ROWS) pending = pending.slice(-VIEW_ROWS);
    flush();
  }
  noteFlush();
}

const notice = (text, tone) => push({ kind: 'notice', ts: nowUs(), text, tone });

function where(ev) {
  const ch = channelById(ev.channelId);
  const name = ch ? channelName(ch) : String(ev.channelId || '');
  const addr = ev.remoteAddress != null ? hostPort(ev.remoteAddress, ev.remotePort) : '';
  return [name, ev.peerId, addr].filter(Boolean).join(' · ');
}

function visible(e) {
  if (e.kind === 'notice') return true;
  if (filter.channelId && e.channelId !== filter.channelId) return false;
  if (filter.direction && e.direction !== filter.direction) return false; // events have no direction
  if (!filter.query) return true;
  const haystack = e.kind === 'event' ? `${e.where} ${e.text}` : `${e.where} ${displayBytes(e)}`;
  return haystack.toLowerCase().includes(filter.query);
}

// RTT is a byte stream. A firmware log may split a character across reads or put many
// lines in one read. Decode at capture time so filtering, pausing and switching to Hex
// don't lose a partial code point. Each row keeps its original bytes for Hex/length.
function captureRttText(row, all) {
  let streams = rttStreams.get(row.channelId);
  if (!streams) { streams = new Map(); rttStreams.set(row.channelId, streams); }
  let stream = streams.get(row.direction);
  if (!stream) { stream = { decoder: new TextDecoder('utf-8') }; streams.set(row.direction, stream); }
  const text = stream.decoder.decode(row.bytes, { stream: true });
  // The same per-row display limit applies to Hex and text. Advance the decoder past
  // omitted bytes too, so the next read starts with the actual state of the stream.
  if (all.length > row.bytes.length) stream.decoder.decode(all.subarray(row.bytes.length), { stream: true });
  row.rttText = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    (c) => c === '\u007f' ? '␡' : String.fromCharCode(0x2400 + c.charCodeAt(0)));
  stream.lastRow = row;
}

function endRttStream(id) {
  const streams = rttStreams.get(id);
  if (!streams) return;
  for (const { decoder, lastRow } of streams.values()) {
    const tail = decoder.decode(); // incomplete UTF-8 at EOF renders the replacement character
    if (tail && !lastRow.gone && lastRow.byteCount === lastRow.bytes.length) {
      lastRow.rttText += tail;
      if (!paused && view !== 'hex' && lastRow.node) lastRow.node.querySelector('.bytes').textContent = lastRow.rttText;
    }
  }
  rttStreams.delete(id);
}

function displayBytes(row) {
  if (view !== 'hex' && row.rttText !== undefined) return row.rttText;
  return view === 'text' ? textView(row.bytes) : toHex(row.bytes);
}

function rowNode(e) {
  const t = el('span', { class: 't', text: fmtTime(e.ts) });
  if (e.kind === 'notice') return el('div', { class: `row notice ${e.tone}` }, t, el('span', { class: 'msg', text: e.text }));
  const ch = el('span', { class: 'ch', text: e.where, title: e.where });
  if (e.kind === 'event') {
    return el('div', { class: 'row event' }, t, ch, el('span', { class: 'dir', text: '◇ 事件' }),
      el('span', { class: 'len' }), el('span', { class: 'msg', text: e.text }));
  }
  const flags = [];
  if (e.byteCount === 0) flags.push('（空数据报）');
  if (e.truncated) flags.push('（已截断）');
  if (e.byteCount > e.bytes.length) flags.push(`（仅显示前 ${e.bytes.length} 字节，共 ${e.byteCount} 字节）`);
  return el('div', { class: `row ${e.direction}` }, t, ch,
    el('span', { class: 'dir', text: e.direction === 'rx' ? '↓ RX' : '↑ TX' }),
    el('span', { class: 'len', text: `${e.byteCount} B` }),
    el('span', { class: 'bytes', text: displayBytes(e) }),
    flags.length ? el('span', { class: 'flag', text: flags.join('') }) : null);
}

function render(force) {
  if (!list || (paused && !force)) return;
  if (expiredNodes.length) {
    for (const node of expiredNodes) node.remove();
    expiredNodes = [];
  }
  const frag = document.createDocumentFragment();
  for (const e of pending) if (!e.gone && visible(e)) frag.append(e.node = rowNode(e));
  pending = [];
  list.append(frag);
  while (list.childElementCount > VIEW_ROWS) list.firstElementChild.remove();
  if (follow) list.scrollTop = list.scrollHeight;
  notes();
}

function rebuild() {
  const active = ringHead ? ring.slice(ringHead) : ring;
  ring = active;
  ringHead = 0;
  expiredNodes = [];
  for (const e of ring) e.node = null;
  pending = ring.slice();
  pausedAdded = 0;
  follow = true;
  list.replaceChildren();
  render(true);
}

function notes() {
  const ev = $('evicted-note');
  ev.hidden = evicted === 0;
  ev.textContent = `较早的 ${evicted.toLocaleString('zh-CN')} 行已移出视图`;
  const pn = $('pause-note');
  pn.hidden = !paused;
  pn.textContent = `已暂停滚动 · 新增 ${pausedAdded.toLocaleString('zh-CN')} 行（采集继续）`;
}

function updateChannelFilter() {
  const sel = $('filter-channel');
  const keep = filter.channelId;
  sel.replaceChildren(option('', '全部通道'), ...channels().map((c) => option(c.id, channelName(c))));
  sel.value = channelById(keep) ? keep : '';
  if (sel.value !== filter.channelId) { filter.channelId = sel.value; rebuild(); }
}

// Used by 数据分析 to apply a saved filter ({direction: rx|tx|both, channelId?}).
export function applyTerminalFilter(f) {
  filter = {
    channelId: f.channelId && channelById(f.channelId) ? f.channelId : '',
    direction: f.direction === 'rx' || f.direction === 'tx' ? f.direction : '',
    query: filter.query,
  };
  $('filter-channel').value = filter.channelId;
  $('filter-dir').value = filter.direction;
  rebuild();
}

export function initTerminal() {
  list = $('msglist');
  list.addEventListener('scroll', () => {
    follow = list.scrollHeight - list.scrollTop - list.clientHeight < 8;
  }, { passive: true });
  // The notes above the list, the drawer and window resizes change the list height without a
  // scroll event; re-pin so that following does not silently stop.
  new ResizeObserver(() => { if (follow && !paused) list.scrollTop = list.scrollHeight; }).observe(list);
  $('filter-channel').addEventListener('change', (e) => { filter.channelId = e.target.value; rebuild(); });
  $('filter-dir').addEventListener('change', (e) => { filter.direction = e.target.value; rebuild(); });
  const searchInput = $('filter-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      filter.query = e.target.value.trim().toLowerCase();
      rebuild();
    });
  }
  for (const r of document.querySelectorAll('input[name="term-view"]')) {
    r.addEventListener('change', () => { if (r.checked) { view = r.value; rebuild(); } });
  }
  const pause = $('btn-pause');
  pause.addEventListener('click', () => {
    paused = !paused;
    pause.setAttribute('aria-pressed', String(paused));
    if (paused) { pausedAdded = 0; notes(); } else rebuild();
  });
  $('btn-clear').addEventListener('click', () => {
    rttStreams.clear();
    for (let i = ringHead; i < ring.length; i++) ring[i].gone = true;
    ring.length = 0;
    ringHead = 0;
    pending = [];
    expiredNodes = [];
    evicted = 0;
    notice('已清屏（采集继续）', 'clear');
    rebuild();
  });
  on('data', (ev) => {
    const all = b64ToBytes(ev.data || '');
    const row = {
      kind: 'data', ts: ev.timestampUs, channelId: ev.channelId, direction: ev.direction, where: where(ev),
      byteCount: Number(ev.byteCount) || all.length, truncated: !!ev.truncated,
      bytes: all.length > MAX_ROW_BYTES ? all.slice(0, MAX_ROW_BYTES) : all,
    };
    if (channelById(ev.channelId)?.type === 'jlinkRtt') captureRttText(row, all);
    push(row);
  });
  on('peer', (ev) => {
    let text;
    if (ev.type === 'peer.connected') text = `对端已连接：${ev.peer.peerId} ${hostPort(ev.peer.remoteAddress, ev.peer.remotePort)}`;
    else if (ev.type === 'peer.disconnected') text = `对端已断开：${ev.peerId}${reasonText(ev.reason) ? `（${reasonText(ev.reason)}）` : ''}`;
    else text = `已拒绝 ${hostPort(ev.remoteAddress, ev.remotePort)} 的连接：${reasonText(ev.reason) || '对端数已满'}`;
    push({ kind: 'event', ts: ev.timestampUs, channelId: ev.channelId, where: where({ channelId: ev.channelId }), text });
  });
  on('lineError', (ev) => push({
    kind: 'event', ts: ev.timestampUs, channelId: ev.channelId, where: where({ channelId: ev.channelId }),
    text: `线路错误：${(ev.errors || []).map((x) => LINE_ERROR_TEXT[x] || x).join('、')}`,
  }));
  on('runtime', (id) => { if (runtime(id)?.state !== 'running') endRttStream(id); });
  on('sync', (state) => {
    if (['shutdown', 'expired', 'nosession'].includes(state)) for (const id of rttStreams.keys()) endRttStream(id);
  });
  on('gap', (reason) => {
    for (const id of rttStreams.keys()) endRttStream(id);
    notice(`事件缺口：期间数据未补回（${GAP_REASON[reason] || reason}）`, 'gap');
  });
  on('project', (ev) => {
    for (const id of rttStreams.keys()) {
      if (ev.cause === 'load' || channelById(id)?.type !== 'jlinkRtt' || runtime(id)?.state !== 'running') endRttStream(id);
    }
    updateChannelFilter();
  });
}

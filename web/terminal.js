// terminal.js: 终端报文视图 (ARCHITECTURE.md #ui 终端与分析). A ring keeps the newest
// 2000 rows (data, peer and line events, notices) and the DOM never holds more.
// Pausing, clearing and filtering change only the view: capture continues and no device
// data is cleared. Stream channels (serial, tcpClient, tcpServer, jlinkRtt) share
// per-(channel, direction, peer) streaming UTF-8 decoding, automatic boundary wrapping,
// multi-slice rendering for large bursts, and optional short-gap coalescing (<= 15 ms,
// <= 4096 B). UDP datagrams are never coalesced and decode independently per datagram.
import { $, el, svgEl, big, fmtTime, toHex, textView, b64ToBytes, onFrame, toast, downloadTextFile } from './util.js';
import { S, on, select, channels, channelById, runtime } from './state.js';
import { channelName, hostPort, LINE_ERROR_TEXT, UI_ICON_SHAPES } from './labels.js';

const VIEW_ROWS = 2000;          // limits.viewRows
const MAX_ROW_BYTES = 4096;      // bytes rendered per row; stream bursts > 4096 B split cleanly across rows
const MAX_EVENT_SLICES = 32;     // max rows emitted from a single giant stream event (128 KiB)
const COALESCE_GAP_US = 15000n;  // 15 ms idle window for coalescing adjacent stream chunks
const STREAM_TYPES = new Set(['serial', 'tcpClient', 'tcpServer', 'jlinkRtt']);
const GAP_REASON = {
  history_evicted: '历史已淘汰', client_too_slow: '页面接收过慢', instance_changed: '后端已重启',
  invalid_cursor: '续接游标无效', sequence_gap: '事件序号不连续', resync_required: '需要重新同步',
};

let ring = [];          // oldest first
let ringHead = 0;       // avoids O(N) Array.shift() on bursts
let pending = [];       // entries not yet in the DOM
let dirtyRows = new Set(); // already-rendered entries updated by coalescing or EOF flush
let expiredNodes = [];  // evicted DOM nodes removed in the next animation frame
let evicted = 0;        // data/event rows pushed out of the ring since the last clear
let pausedAdded = 0;
let paused = false;
let coalesce = true;    // stream short-gap coalescing (never affects UDP or raw bytes)
let wrapLines = true;   // automatic boundary line wrapping (default ON: zero horizontal scroll)
let follow = true;      // keep the newest row in view; cleared when the user scrolls up, set again at the bottom
let view = 'auto';      // RTT log text and other channels' Hex can share the same timeline
let filter = { channelId: '', direction: '', query: '' };
let allChannelsMode = false;
let pendingChannelFilter = null; // channelId selected before SSE project.updated arrives
let list = null;
// channelId -> Map<`${direction}\0${peerId}`, { decoder: TextDecoder, lastRow: object|null }>
const channelStreams = new Map();

const RTT_LEVEL_RE = /^(?:[ \t\r]|\u241b\[[0-9;?]*[A-Za-z])*(?:\[[0-9:. -]+\]\s*)?\[?([IDWE])\//;
const RTT_LEVEL_CLASS = {
  I: 'rtt-info',
  D: 'rtt-debug',
  W: 'rtt-warn',
  E: 'rtt-error',
};
const RTT_CLASSES = ['rtt-info', 'rtt-debug', 'rtt-warn', 'rtt-error', 'rtt-other'];

export function classifyRttLogLine(line) {
  const m = RTT_LEVEL_RE.exec(line);
  return (m && RTT_LEVEL_CLASS[m[1]]) || 'rtt-other';
}

const nowUs = () => BigInt(Date.now()) * 1000n;
const reasonText = (r) => (r && typeof r === 'object' ? r.message || r.code : r) || '';
const flush = onFrame(() => render(false));
const noteFlush = onFrame(notes);

function formatStreamText(text) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    (c) => (c === '\u007f' ? '␡' : String.fromCharCode(0x2400 + c.charCodeAt(0))));
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function lastEntry() {
  return ring.length > ringHead ? ring[ring.length - 1] : null;
}

function sealTail() {
  const tail = lastEntry();
  if (tail) tail.sealed = true;
}

function isTextShown(row) {
  if (view === 'hex') return false;
  if (view === 'text') return true;
  return row.channelType === 'jlinkRtt';
}

function displayBytes(row) {
  if (isTextShown(row)) return row.streamText !== undefined ? row.streamText : textView(row.bytes);
  return toHex(row.bytes);
}

function rowFlagsText(e) {
  const flags = [];
  if (e.byteCount === 0) flags.push('（空数据报）');
  if (e.truncated) flags.push('（已截断）');
  if (e.byteCount > e.bytes.length) flags.push(`（仅显示前 ${e.bytes.length} 字节，共 ${e.byteCount} 字节）`);
  return flags.join('');
}

function push(entry) {
  ring.push(entry);
  if (ring.length - ringHead > VIEW_ROWS) {
    const old = ring[ringHead++];
    old.gone = true;
    dirtyRows.delete(old);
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
    entry.inPending = true;
    pending.push(entry);
    if (pending.length > VIEW_ROWS) {
      const cut = pending.length - VIEW_ROWS;
      for (let i = 0; i < cut; i++) pending[i].inPending = false;
      pending = pending.slice(-VIEW_ROWS);
    }
    flush();
  }
  noteFlush();
}

const notice = (text, tone) => {
  sealTail();
  push({ kind: 'notice', ts: nowUs(), text, tone, sealed: true });
};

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

// Stream channels (serial, tcpClient, tcpServer, jlinkRtt) may split multi-byte UTF-8
// code points across OS reads. Decode at capture time per (channelId, direction, peerId)
// so filtering, pausing and switching to Hex never lose partial code points or raw bytes.
function getStream(channelId, direction, peerId) {
  let streams = channelStreams.get(channelId);
  if (!streams) { streams = new Map(); channelStreams.set(channelId, streams); }
  const key = `${direction}\0${peerId}`;
  let stream = streams.get(key);
  if (!stream) { stream = { decoder: new TextDecoder('utf-8'), lastRow: null }; streams.set(key, stream); }
  return stream;
}

function decodeStreamChunk(stream, shownBytes, allBytes) {
  const text = stream.decoder.decode(shownBytes, { stream: true });
  // Advance the decoder past omitted tail bytes too, so the next read starts cleanly.
  if (allBytes.length > shownBytes.length) stream.decoder.decode(allBytes.subarray(shownBytes.length), { stream: true });
  return formatStreamText(text);
}

function flushStreamEntry(stream) {
  const tail = stream.decoder.decode(); // incomplete UTF-8 at EOF renders U+FFFD
  const row = stream.lastRow;
  if (row) row.sealed = true;
  if (tail && row && !row.gone && row.byteCount === row.bytes.length) {
    row.streamText = (row.streamText || '') + formatStreamText(tail);
    if (!paused && row.node && isTextShown(row)) {
      dirtyRows.add(row);
      flush();
    }
  }
}

function endChannelStreams(channelId, onlyPeerId = null) {
  const streams = channelStreams.get(channelId);
  if (!streams) return;
  if (onlyPeerId != null) {
    const suffix = `\0${onlyPeerId}`;
    for (const [key, stream] of [...streams.entries()]) {
      if (key.endsWith(suffix)) {
        flushStreamEntry(stream);
        streams.delete(key);
      }
    }
    if (!streams.size) channelStreams.delete(channelId);
    return;
  }
  for (const stream of streams.values()) flushStreamEntry(stream);
  channelStreams.delete(channelId);
}

function endAllStreams() {
  for (const id of [...channelStreams.keys()]) endChannelStreams(id);
  sealTail();
}

function serialWireTimingUs(ch, byteCount) {
  if (!ch || ch.type !== 'serial' || byteCount <= 0) return { wireUs: 0n, tailAllowanceUs: 0n };
  const s = ch.settings || {};
  const baud = Number(s.baudRate) || 0;
  if (baud <= 0) return { wireUs: 0n, tailAllowanceUs: 0n };
  const stop = Number(s.stopBits) === 2 ? 2 : Number(s.stopBits) === 1.5 ? 1.5 : 1;
  const parity = s.parity && s.parity !== 'none' ? 1 : 0;
  const bitsPerChar = 1 + (Number(s.dataBits) || 8) + parity + stop;
  const wireUs = BigInt(Math.ceil((byteCount * bitsPerChar * 1_000_000) / baud));
  const intervalMs = Math.min(20, Math.max(4, Math.ceil((bitsPerChar * 1000 * 3.5) / baud)));
  const tailAllowanceUs = BigInt(Math.max(0, intervalMs - 4) * 1000);
  return { wireUs, tailAllowanceUs };
}

function canCoalesce(prev, ch, ev, channelType, tsBig, all, incomingCount, peerId, operationId) {
  if (!coalesce || !prev || prev.gone || prev.sealed) return false;
  if (prev.kind !== 'data' || !STREAM_TYPES.has(channelType)) return false; // UDP is strictly never coalesced
  if (paused && prev.node) return false; // never mutate a frozen row while scroll is paused
  if (prev.channelId !== ev.channelId || prev.direction !== ev.direction) return false;
  if (prev.channelType !== channelType) return false;
  if (prev.peerId !== peerId || prev.operationId !== operationId) return false;
  if (prev.truncated || ev.truncated) return false;
  if (all.length === 0 || incomingCount !== all.length || prev.byteCount !== prev.bytes.length) return false;
  if (prev.byteCount + all.length > MAX_ROW_BYTES) return false;
  // On RTT log streams, keep complete newline-terminated lines as distinct timestamped rows.
  if (channelType === 'jlinkRtt' && prev.bytes.length > 0 && prev.bytes[prev.bytes.length - 1] === 0x0a) return false;
  const delta = tsBig - prev.lastTs;
  if (delta < 0n) return false;
  // Timestamp is recorded when OS ReadFile completes (after incomingCount bytes clocked in);
  // subtracting nominal serial wire time recovers the true inter-chunk silence on the line.
  const { wireUs, tailAllowanceUs } = serialWireTimingUs(ch, incomingCount);
  const idleUs = delta > wireUs ? delta - wireUs : 0n;
  return idleUs <= COALESCE_GAP_US + tailAllowanceUs;
}

function dirBadge(direction) {
  if (direction === 'event') {
    return el('span', { class: 'dir' }, svgEl('0 0 24 24', UI_ICON_SHAPES.diamond, 'svg-ico dir-ico'), '事件');
  }
  const isRx = direction === 'rx';
  return el('span', { class: 'dir' },
    svgEl('0 0 24 24', isRx ? UI_ICON_SHAPES.arrowDown : UI_ICON_SHAPES.arrowUp, 'svg-ico dir-ico'),
    isRx ? 'RX' : 'TX');
}

function applyBytesContent(bytesEl, e) {
  const text = displayBytes(e);
  bytesEl.classList.remove(...RTT_CLASSES);
  if (e.channelType !== 'jlinkRtt' || e.direction !== 'rx' || !isTextShown(e)) {
    if (bytesEl.childElementCount) bytesEl.replaceChildren();
    bytesEl.textContent = text;
    return;
  }
  const lines = text.match(/[^\n]*\n|[^\n]+/g);
  if (!lines || lines.length <= 1) {
    if (bytesEl.childElementCount) bytesEl.replaceChildren();
    bytesEl.textContent = text;
    bytesEl.classList.add(classifyRttLogLine(text));
    return;
  }
  const runs = [];
  for (const line of lines) {
    const cls = classifyRttLogLine(line);
    const prev = runs[runs.length - 1];
    if (prev && prev.cls === cls) prev.text += line;
    else runs.push({ cls, text: line });
  }
  if (runs.length === 1) {
    if (bytesEl.childElementCount) bytesEl.replaceChildren();
    bytesEl.textContent = text;
    bytesEl.classList.add(runs[0].cls);
    return;
  }
  bytesEl.textContent = '';
  bytesEl.replaceChildren(...runs.map((r) => el('span', { class: r.cls, text: r.text })));
}

function rowNode(e) {
  const t = el('span', { class: 't', text: fmtTime(e.ts) });
  if (e.kind === 'notice') return el('div', { class: `row notice ${e.tone}` }, t, el('span', { class: 'msg', text: e.text }));
  const ch = el('span', { class: 'ch', text: e.where, title: e.where });
  if (e.kind === 'event') {
    return el('div', { class: 'row event' }, t, ch, dirBadge('event'),
      el('span', { class: 'len' }), el('span', { class: 'msg', text: e.text }));
  }
  const flagText = rowFlagsText(e);
  const bytesNode = el('span', { class: 'bytes' });
  applyBytesContent(bytesNode, e);
  const rowCls = e.channelType === 'jlinkRtt' && e.direction === 'rx' ? `row ${e.direction} rtt-rx` : `row ${e.direction}`;
  return el('div', { class: rowCls }, t, ch,
    dirBadge(e.direction),
    el('span', { class: 'len', text: `${e.byteCount} B` }),
    bytesNode,
    flagText ? el('span', { class: 'flag', text: flagText }) : null);
}

function updateRowNode(e) {
  if (!e.node || e.kind !== 'data') return;
  const lenNode = e.node.querySelector('.len');
  if (lenNode) lenNode.textContent = `${e.byteCount} B`;
  const bytesNode = e.node.querySelector('.bytes');
  if (bytesNode) applyBytesContent(bytesNode, e);
  const flagText = rowFlagsText(e);
  const flagNode = e.node.querySelector('.flag');
  if (flagNode) flagNode.textContent = flagText;
  else if (flagText) e.node.append(el('span', { class: 'flag', text: flagText }));
}

function render(force) {
  if (!list || (paused && !force)) return;
  if (expiredNodes.length) {
    for (const node of expiredNodes) if (typeof node.remove === 'function') node.remove();
    expiredNodes = [];
  }
  if (dirtyRows.size) {
    for (const row of dirtyRows) if (!row.gone) updateRowNode(row);
    dirtyRows.clear();
  }
  const frag = document.createDocumentFragment();
  for (const e of pending) {
    e.inPending = false;
    if (!e.gone && !e.node && visible(e)) frag.append(e.node = rowNode(e));
  }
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
  dirtyRows.clear();
  for (const e of ring) { e.node = null; e.inPending = true; }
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

function syncDirectionControls() {
  const sel = $('filter-dir');
  if (sel) sel.value = filter.direction;
  for (const r of document.querySelectorAll('input[name="filter-dir"]')) {
    r.checked = r.value === filter.direction;
  }
}

export function getTerminalFilter() {
  return { ...filter, allChannels: allChannelsMode };
}

function syncChannelFilterControl() {
  const btn = $('btn-all-channels');
  if (!btn) return;
  const multi = channels().length > 1;
  btn.hidden = !multi;
  btn.setAttribute('aria-pressed', String(allChannelsMode && filter.channelId === ''));
}

function selectChannelFilter(id) {
  allChannelsMode = false;
  if (!id) {
    pendingChannelFilter = null;
    if (filter.channelId !== '') { filter.channelId = ''; rebuild(); }
    syncChannelFilterControl();
    return;
  }
  if (!channelById(id)) {
    pendingChannelFilter = id;
    syncChannelFilterControl();
    return;
  }
  pendingChannelFilter = null;
  if (filter.channelId !== id) {
    filter.channelId = id;
    rebuild();
  }
  syncChannelFilterControl();
}

function updateChannelFilter() {
  const multi = channels().length > 1;
  if (!multi) allChannelsMode = false;
  let wanted = '';
  if (allChannelsMode && multi) wanted = '';
  else if (pendingChannelFilter && channelById(pendingChannelFilter)) {
    wanted = pendingChannelFilter;
    pendingChannelFilter = null;
  } else if (filter.channelId && channelById(filter.channelId)) wanted = filter.channelId;
  else if (S.selectedChannelId && channelById(S.selectedChannelId)) wanted = S.selectedChannelId;
  if (wanted !== filter.channelId) { filter.channelId = wanted; rebuild(); }
  syncChannelFilterControl();
}

// Used by 数据分析 to apply a saved filter ({direction: rx|tx|both, channelId?}).
export function applyTerminalFilter(f) {
  pendingChannelFilter = null;
  if (f.channelId && channelById(f.channelId)) {
    allChannelsMode = false;
    filter.channelId = f.channelId;
    select(f.channelId);
  } else {
    allChannelsMode = channels().length > 1;
    filter.channelId = '';
  }
  filter.direction = f.direction === 'rx' || f.direction === 'tx' ? f.direction : '';
  syncDirectionControls();
  syncChannelFilterControl();
  rebuild();
}

export function initTerminal() {
  list = $('msglist');
  list.classList.toggle('nowrap', !wrapLines);
  list.addEventListener('scroll', () => {
    follow = list.scrollHeight - list.scrollTop - list.clientHeight < 8;
  }, { passive: true });
  // The notes above the list, the drawer and window resizes change the list height without a
  // scroll event; re-pin so that following does not silently stop.
  new ResizeObserver(() => { if (follow && !paused) list.scrollTop = list.scrollHeight; }).observe(list);
  $('btn-all-channels')?.addEventListener('click', () => {
    allChannelsMode = !allChannelsMode;
    pendingChannelFilter = null;
    filter.channelId = allChannelsMode
      ? ''
      : (S.selectedChannelId && channelById(S.selectedChannelId) ? S.selectedChannelId : '');
    syncChannelFilterControl();
    rebuild();
  });
  const dirSel = $('filter-dir');
  if (dirSel) {
    dirSel.addEventListener('change', (e) => {
      filter.direction = e.target.value;
      syncDirectionControls();
      rebuild();
    });
  }
  for (const r of document.querySelectorAll('input[name="filter-dir"]')) {
    r.addEventListener('change', () => {
      if (r.checked) {
        filter.direction = r.value;
        syncDirectionControls();
        rebuild();
      }
    });
  }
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
  const wrapBtn = $('btn-wrap');
  if (wrapBtn) {
    wrapBtn.setAttribute('aria-pressed', String(wrapLines));
    wrapBtn.addEventListener('click', () => {
      wrapLines = !wrapLines;
      wrapBtn.setAttribute('aria-pressed', String(wrapLines));
      list.classList.toggle('nowrap', !wrapLines);
      if (follow && !paused) list.scrollTop = list.scrollHeight;
      toast(wrapLines ? '已开启到边界自动换行' : '已切换为单行横向滚动');
    });
  }
  const coalesceBtn = $('btn-coalesce');
  if (coalesceBtn) {
    coalesceBtn.setAttribute('aria-pressed', String(coalesce));
    coalesceBtn.addEventListener('click', () => {
      coalesce = !coalesce;
      coalesceBtn.setAttribute('aria-pressed', String(coalesce));
      if (!coalesce) sealTail();
      toast(coalesce ? '已开启智能合包显示' : '已关闭合包（逐块显示）');
    });
  }
  const pause = $('btn-pause');
  pause.addEventListener('click', () => {
    paused = !paused;
    pause.setAttribute('aria-pressed', String(paused));
    pause.title = paused ? '继续滚动' : '暂停滚动';
    pause.setAttribute('aria-label', paused ? '继续滚动' : '暂停滚动');
    pause.replaceChildren(svgEl('0 0 24 24', paused ? UI_ICON_SHAPES.play : UI_ICON_SHAPES.pause, 'svg-ico'));
    if (paused) { sealTail(); pausedAdded = 0; notes(); } else rebuild();
    toast(paused ? '已暂停滚动（后台采集继续）' : '已恢复实时滚动');
  });
  $('btn-clear').addEventListener('click', () => {
    channelStreams.clear();
    dirtyRows.clear();
    for (let i = ringHead; i < ring.length; i++) ring[i].gone = true;
    ring.length = 0;
    ringHead = 0;
    pending = [];
    expiredNodes = [];
    evicted = 0;
    notice('已清屏（采集继续）', 'clear');
    rebuild();
    toast('终端日志已清空');
  });
  const exportBtn = $('btn-export-log');
  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      const lines = [];
      for (let i = ringHead; i < ring.length; i++) {
        const e = ring[i];
        if (!visible(e)) continue;
        if (e.kind === 'notice') lines.push(`[${fmtTime(e.ts)}] [NOTICE] ${e.text}`);
        else if (e.kind === 'event') lines.push(`[${fmtTime(e.ts)}] [${e.where}] [EVENT] ${e.text}`);
        else lines.push(`[${fmtTime(e.ts)}] [${e.where}] ${e.direction.toUpperCase()} (${e.byteCount} B) ${displayBytes(e)}`);
      }
      if (!lines.length) { toast('当前视图暂无可导出的日志'); return; }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      if (downloadTextFile(`linkscope-terminal-${stamp}.log`, lines.join('\r\n') + '\r\n')) {
        toast(`已导出 ${lines.length} 行日志为 .log`);
      }
    });
  }
  on('data', (ev) => {
    const ch = channelById(ev.channelId);
    const channelType = ch ? ch.type : '';
    const isStream = STREAM_TYPES.has(channelType);
    const all = b64ToBytes(ev.data || '');
    const incomingCount = ev.byteCount != null ? Number(ev.byteCount) : all.length;
    const peerId = ev.peerId || '';
    const operationId = ev.operationId || '';
    const tsBig = big(ev.timestampUs);
    const prev = lastEntry();

    if (canCoalesce(prev, ch, ev, channelType, tsBig, all, incomingCount, peerId, operationId)) {
      const stream = getStream(ev.channelId, ev.direction, peerId);
      const chunkText = decodeStreamChunk(stream, all, all);
      prev.bytes = concatBytes(prev.bytes, all);
      prev.byteCount += incomingCount;
      prev.streamText = (prev.streamText || '') + chunkText;
      prev.lastTs = tsBig;
      if (prev.byteCount >= MAX_ROW_BYTES || (channelType === 'jlinkRtt' && all.length > 0 && all[all.length - 1] === 0x0a)) {
        prev.sealed = true;
      }
      stream.lastRow = prev;
      if (!paused) {
        if (prev.node) {
          dirtyRows.add(prev);
          flush();
        } else if (!prev.inPending && visible(prev)) {
          prev.inPending = true;
          pending.push(prev);
          flush();
        }
      }
      return;
    }

    // Large stream bursts (> 4096 B, e.g. 64 KiB serial TX or RTT dump) split cleanly across
    // consecutive 4096 B rows so all bytes remain readable without horizontal scrolling.
    if (isStream && !ev.truncated && incomingCount === all.length && all.length > MAX_ROW_BYTES) {
      const stream = getStream(ev.channelId, ev.direction, peerId);
      const totalSlices = Math.ceil(all.length / MAX_ROW_BYTES);
      const shownSlices = Math.min(totalSlices, MAX_EVENT_SLICES);
      const whereText = where(ev);
      for (let s = 0; s < shownSlices; s++) {
        const start = s * MAX_ROW_BYTES;
        const isLastShown = s === shownSlices - 1;
        const shownSlice = all.subarray(start, Math.min(start + MAX_ROW_BYTES, all.length));
        const fullTail = isLastShown ? all.subarray(start) : shownSlice;
        const row = {
          kind: 'data', ts: ev.timestampUs, lastTs: tsBig, channelId: ev.channelId, channelType,
          direction: ev.direction, peerId, operationId, where: whereText,
          byteCount: fullTail.length, truncated: false, bytes: new Uint8Array(shownSlice),
          sealed: !isLastShown || fullTail.length >= MAX_ROW_BYTES,
          inPending: false,
        };
        row.streamText = decodeStreamChunk(stream, row.bytes, fullTail);
        stream.lastRow = row;
        push(row);
      }
      return;
    }

    const shownBytes = all.length > MAX_ROW_BYTES ? all.slice(0, MAX_ROW_BYTES) : all;
    const row = {
      kind: 'data', ts: ev.timestampUs, lastTs: tsBig, channelId: ev.channelId, channelType,
      direction: ev.direction, peerId, operationId, where: where(ev),
      byteCount: incomingCount, truncated: !!ev.truncated, bytes: shownBytes,
      sealed: !isStream || !!ev.truncated || incomingCount !== shownBytes.length || shownBytes.length >= MAX_ROW_BYTES,
      inPending: false,
    };
    if (isStream) {
      const stream = getStream(ev.channelId, ev.direction, peerId);
      row.streamText = decodeStreamChunk(stream, shownBytes, all);
      stream.lastRow = row;
    }
    push(row);
  });
  on('peer', (ev) => {
    sealTail();
    if (ev.type === 'peer.disconnected') endChannelStreams(ev.channelId, ev.peerId || '');
    let text;
    if (ev.type === 'peer.connected') text = `对端已连接：${ev.peer.peerId} ${hostPort(ev.peer.remoteAddress, ev.peer.remotePort)}`;
    else if (ev.type === 'peer.disconnected') text = `对端已断开：${ev.peerId}${reasonText(ev.reason) ? `（${reasonText(ev.reason)}）` : ''}`;
    else text = `已拒绝 ${hostPort(ev.remoteAddress, ev.remotePort)} 的连接：${reasonText(ev.reason) || '对端数已满'}`;
    push({ kind: 'event', ts: ev.timestampUs, channelId: ev.channelId, where: where({ channelId: ev.channelId }), text, sealed: true });
  });
  on('lineError', (ev) => {
    sealTail();
    push({
      kind: 'event', ts: ev.timestampUs, channelId: ev.channelId, where: where({ channelId: ev.channelId }),
      text: `线路错误：${(ev.errors || []).map((x) => LINE_ERROR_TEXT[x] || x).join('、')}`, sealed: true,
    });
  });
  on('runtime', (id) => {
    const tail = lastEntry();
    if (tail && tail.channelId === id) tail.sealed = true;
    if (runtime(id)?.state !== 'running') endChannelStreams(id);
  });
  on('sync', (state) => {
    if (['shutdown', 'expired', 'nosession'].includes(state)) endAllStreams();
  });
  on('gap', (reason) => {
    endAllStreams();
    notice(`事件缺口：期间数据未补回（${GAP_REASON[reason] || reason}）`, 'gap');
  });
  on('selection', selectChannelFilter);
  on('channelActivate', selectChannelFilter);
  on('project', (ev) => {
    if (ev.cause === 'load' || ev.instanceChanged || ev.projectChanged) {
      pendingChannelFilter = null;
      allChannelsMode = false;
    }
    if (ev.cause === 'load') sealTail();
    for (const id of [...channelStreams.keys()]) {
      const ch = channelById(id);
      if (ev.cause === 'load' || !ch || !STREAM_TYPES.has(ch.type) || runtime(id)?.state !== 'running') {
        endChannelStreams(id);
      }
    }
    updateChannelFilter();
  });
  updateChannelFilter();
  if (S.selectedChannelId) selectChannelFilter(S.selectedChannelId);
}

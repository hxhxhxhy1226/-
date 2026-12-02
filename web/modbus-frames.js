// modbus-frames.js: Modbus 帧记录 (docs/API.md §10 modbus.frame). 一次读取不等于一帧：
// 帧边界只来自后端的 modbus.frame 事件。坏帧保留原始字节和原因；角色未判定时如实显示。
import { $, el, fmtTime, onFrame } from './util.js';
import { S, on } from './state.js';
import { FRAME_STATUS, ROLE_TEXT, fcHex } from './labels.js';

const KEEP = 2000; // frames kept in memory for all channels
const SHOW = 500;  // rows shown for the selected channel
let ring = [];
let pending = [];
const total = new Map(); // channelId -> frames received (for the 移出视图 notice)

const visible = (f) => f.channelId === S.selectedChannelId || f.channelId === '*';
const nowUs = () => BigInt(Date.now()) * 1000n;

function node(f) {
  const t = el('span', { class: 't mono', text: fmtTime(f.timestampUs) });
  if (f.notice) return el('li', { class: 'frame notice gap' }, t, el('span', { class: 'msg', text: f.notice }));
  const [text, icon, tone] = FRAME_STATUS[f.status] || [String(f.status), '?', 'plain'];
  const meta = [ROLE_TEXT[f.role] || f.role, f.transactionId != null ? `TID ${f.transactionId}` : null, f.peerId].filter(Boolean).join(' · ');
  const summary = f.summary || (f.functionCode != null ? `单元 ${f.unitId} · ${fcHex(f.functionCode)}` : '');
  return el('li', { class: `frame fr ${tone}` },
    el('div', { class: 'frame-head' }, t,
      el('span', { class: 'dir', text: f.direction === 'rx' ? '↓ RX' : '↑ TX' }),
      el('span', { class: `status ${tone}` }, el('span', { class: 'ico', 'aria-hidden': 'true', text: icon }), text),
      el('span', { class: 'meta', text: meta }),
      el('span', { class: 'summary', text: summary })),
    el('div', { class: 'bytes mono', text: f.bytes || '' }),
    f.reason ? el('div', { class: 'reason', text: `原因：${f.reason}` }) : null);
}

function note() {
  const ol = $('mb-frames');
  const n = total.get(S.selectedChannelId) || 0;
  const shown = ol.getElementsByClassName('fr').length;
  const box = $('mb-frames-note');
  box.textContent = n === 0 ? '暂无帧记录：发起请求，或在“数据分析”中为通道绑定 Modbus 解析后显示'
    : n > shown ? `较早的 ${(n - shown).toLocaleString('zh-CN')} 帧已移出视图（显示最近 ${shown} 帧）` : `共 ${n} 帧`;
}

const flush = onFrame(() => {
  const ol = $('mb-frames');
  const atBottom = ol.scrollHeight - ol.scrollTop - ol.clientHeight < 8;
  const frag = document.createDocumentFragment();
  for (const f of pending) if (visible(f)) frag.append(node(f));
  pending = [];
  ol.append(frag);
  while (ol.childElementCount > SHOW) ol.firstElementChild.remove();
  if (atBottom) ol.scrollTop = ol.scrollHeight;
  note();
});

function push(f) {
  ring.push(f);
  if (ring.length > KEEP * 1.25) ring = ring.slice(-KEEP);
  pending.push(f);
  if (pending.length > SHOW * 2) pending = pending.slice(-SHOW * 2);
  flush();
}

function rebuild() {
  $('mb-frames').replaceChildren();
  pending = ring.filter(visible).slice(-SHOW);
  flush();
}

export function initModbusFrames() {
  on('frame', (ev) => {
    total.set(ev.channelId, (total.get(ev.channelId) || 0) + 1);
    push(ev);
  });
  on('gap', () => push({ channelId: '*', timestampUs: nowUs(), notice: '事件缺口：期间的帧记录未补回' }));
  on('selection', rebuild);
  rebuild();
}

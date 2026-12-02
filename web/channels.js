// channels.js: channel picker column and the connection status bar (ARCHITECTURE.md
// #ui 页面层级/可操作状态, docs/API.md §4–§6, §13). Opening and closing are explicit
// user actions; results are shown only once the operation is terminal.
import { $, el, svgEl, option, fmtCount, onFrame } from './util.js';
import { api, seg, errorText } from './api.js';
import { S, on, emit, channels, channelById, runtime, select, sendLock, isLocked } from './state.js';
import { TYPE_TEXT, TYPE_ICON_SHAPES, NEXT_STEP, channelName, channelSummary, channelChips, stateView, hostPort } from './labels.js';
import { track } from './ops.js';
import { confirmDialog } from './dialogs.js';
import { openChannelDialog } from './channel-dialog.js';

const PRIMARY = { stopped: ['打开', 'open'], opening: ['取消打开', 'close'], running: ['关闭', 'close'], error: ['关闭', 'close'], closing: ['正在关闭…', null] };
const items = new Map();    // channelId -> list item nodes
const notes = new Map();    // channelId -> last action result
const peerSel = new Map();  // channelId -> peerId chosen by the user (never automatic)
const posting = new Set();
let statusIconType = '';
let statusChipsKey = '';

const setText = (node, t) => { if (node && node.textContent !== t) node.textContent = t; };
const render = onFrame(() => { renderList(); renderStatus(); refocusAfterDelete(); });

function renderTypeIcon(box, chType) {
  box.replaceChildren(svgEl('0 0 24 24', TYPE_ICON_SHAPES[chType] || TYPE_ICON_SHAPES.serial));
}

// A deleted channel takes its 删除 button with it, so keyboard focus would fall back to
// <body>. Once the channel has left the list, move focus to the next sensible control.
let deletedId = null;
function refocusAfterDelete() {
  if (!deletedId || channelById(deletedId)) return;
  deletedId = null;
  const a = document.activeElement;
  if (a && a !== document.body && a !== $('btn-delete')) return; // the user has moved on
  const shown = (n) => n && !n.hidden && n.getClientRects().length > 0;
  const target = [$('btn-primary'), $('btn-add-channel'), $('btn-menu')].find(shown);
  if (target) target.focus();
}

// The tcpServer peer the user picked, if it is still connected.
export function selectedPeer(id) {
  const p = peerSel.get(id);
  const rt = runtime(id);
  return p && rt && rt.peers.some((x) => x.peerId === p) ? p : null;
}

function makeItem(id) {
  const typeIco = el('span', { class: 'ch-type-ico', 'aria-hidden': 'true' });
  const nm = el('span', { class: 'nm' });
  const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
  const typeLbl = el('span', { class: 'ch-type-lbl' });
  const stLbl = el('span', { class: 'ch-st-lbl' });
  const rxVal = el('b', { class: 'rx-c', text: '0' });
  const txVal = el('b', { class: 'tx-c', text: '0' });
  const top = el('span', { class: 'ch-top' }, typeIco, nm, dot);
  const meta = el('span', { class: 'ch-meta' }, typeLbl, stLbl);
  const mini = el('span', { class: 'mini-stat mono' },
    el('span', {}, 'RX ', rxVal, ' B'),
    el('span', {}, 'TX ', txVal, ' B'));
  const btn = el('button', { type: 'button', class: 'chan ch-card', onclick: () => select(id) }, top, meta, mini);
  return { li: el('li', {}, btn), btn, typeIco, nm, dot, typeLbl, stLbl, rxVal, txVal, renderedType: '' };
}

function renderList() {
  const list = $('channel-list');
  const all = channels();
  setText($('ch-count'), `${all.length} 个`);
  for (const [id, it] of items) if (!channelById(id)) { it.li.remove(); items.delete(id); }
  all.forEach((ch, i) => {
    let it = items.get(ch.id);
    if (!it) { it = makeItem(ch.id); items.set(ch.id, it); }
    if (list.children[i] !== it.li) list.insertBefore(it.li, list.children[i] || null);
    if (it.renderedType !== ch.type) {
      it.renderedType = ch.type;
      it.typeIco.className = `ch-type-ico ico-${ch.type}`;
      renderTypeIcon(it.typeIco, ch.type);
    }
    const sv = stateView(ch, runtime(ch.id));
    const c = S.counters.get(ch.id);
    it.btn.className = `chan ch-card card-${sv.state}`;
    it.dot.className = `dot dot-${sv.state}`;
    setText(it.nm, channelName(ch));
    setText(it.typeLbl, TYPE_TEXT[ch.type] || ch.type);
    it.stLbl.className = `ch-st-lbl st-${sv.state}`;
    setText(it.stLbl, `${sv.icon} ${sv.text}`);
    setText(it.rxVal, fmtCount(c && c.rxBytes));
    setText(it.txVal, fmtCount(c && c.txBytes));
    if (ch.id === S.selectedChannelId) it.btn.setAttribute('aria-current', 'true');
    else it.btn.removeAttribute('aria-current');
  });
  $('channel-empty').hidden = all.length > 0;
}

function renderPeers(ch, rt) {
  const wrap = $('peer-wrap');
  wrap.hidden = !ch || ch.type !== 'tcpServer';
  if (wrap.hidden) return;
  const peers = (rt && rt.state === 'running' && rt.peers) || [];
  const sel = $('peer-select');
  const cur = selectedPeer(ch.id);
  if (!cur) peerSel.delete(ch.id);
  const key = `${ch.id}|${peers.map((p) => p.peerId).join(',')}`;
  if (sel.dataset.key !== key) {
    sel.replaceChildren(option('', peers.length ? '请选择对端' : '无客户端'),
      ...peers.map((p) => option(p.peerId, `${p.peerId} · ${hostPort(p.remoteAddress, p.remotePort)}`)));
    sel.dataset.key = key;
  }
  sel.value = cur || '';
  sel.disabled = !peers.length || isLocked();
}

function renderStatus() {
  const ch = channelById(S.selectedChannelId);
  const rt = ch ? runtime(ch.id) : null;
  const sv = stateView(ch, rt);
  const stIcoBox = $('st-type-icon');
  if (stIcoBox) {
    stIcoBox.hidden = !ch;
    if (ch && statusIconType !== ch.type) {
      statusIconType = ch.type;
      stIcoBox.className = `ch-type-ico st-type-ico ico-${ch.type}`;
      renderTypeIcon(stIcoBox, ch.type);
    } else if (!ch) {
      statusIconType = '';
    }
  }
  setText($('st-name'), channelName(ch));
  const chipsBox = $('st-chips');
  if (chipsBox) {
    chipsBox.hidden = !ch;
    if (ch) {
      const chips = channelChips(ch);
      const nextKey = chips.join('\0');
      if (statusChipsKey !== nextKey) {
        statusChipsKey = nextKey;
        chipsBox.replaceChildren(...chips.map((t) => el('span', { class: 'chip mono', text: t })));
      }
    } else {
      statusChipsKey = '';
      chipsBox.replaceChildren();
    }
  }
  const summaryNode = $('st-summary');
  if (summaryNode) {
    summaryNode.hidden = !!ch && !!chipsBox;
    setText(summaryNode, ch ? `${TYPE_TEXT[ch.type] || ch.type} · ${channelSummary(ch)}` : '在通道栏选择或添加通道');
  }
  $('st-state').hidden = !ch;
  $('st-state').className = `st-state pill-${sv.state}`;
  $('st-icon').className = `ico st-${sv.state}`;
  setText($('st-icon'), sv.icon);
  setText($('st-text'), sv.text);
  const reason = rt && rt.stateReason;
  let rText = '';
  if (ch && reason && sv.state === 'error') rText = `原因：${reason.message || reason.code}。${NEXT_STEP[reason.code] || ''}关闭后可重试。`;
  else if (ch && reason && sv.state === 'stopped') rText = `上次停止：${reason.message || reason.code}`;
  $('st-reason').hidden = !rText;
  setText($('st-reason'), rText);
  const ep = rt && rt.endpoint;
  const epText = ep ? `本地 ${hostPort(ep.localAddress, ep.localPort)}${ep.remoteAddress ? ` · 远端 ${hostPort(ep.remoteAddress, ep.remotePort)}` : ''}` : '';
  $('st-endpoint').hidden = !epText;
  setText($('st-endpoint'), epText);
  const counterNode = $('st-counters');
  if (counterNode) {
    const c = ch ? S.counters.get(ch.id) : null;
    counterNode.hidden = !ch;
    if (ch) {
      if ($('st-rx') && $('st-tx')) {
        setText($('st-rx'), fmtCount(c && c.rxBytes));
        setText($('st-tx'), fmtCount(c && c.txBytes));
      } else {
        setText(counterNode, `RX ${fmtCount(c && c.rxBytes)} B · TX ${fmtCount(c && c.txBytes)} B`);
      }
    }
  }
  renderPeers(ch, rt);
  const [label, action] = PRIMARY[sv.state] || PRIMARY.stopped;
  const lock = sendLock();
  const btn = $('btn-primary');
  btn.hidden = !ch;
  setText(btn, label);
  btn.classList.toggle('stop-btn', sv.state === 'running');
  btn.setAttribute('aria-disabled', String(!action || !!lock || (ch && posting.has(ch.id))));
  $('primary-reason').hidden = !(ch && lock);
  setText($('primary-reason'), lock ? `⊘ ${lock}` : '');
  $('btn-edit').hidden = $('btn-delete').hidden = !(ch && sv.state === 'stopped');
  setText($('action-note'), (ch && notes.get(ch.id)) || '');
}

function note(id, text) { notes.set(id, text); render(); }

function opText(action, op) {
  const verb = action === 'open' ? '打开' : '关闭';
  if (!op) return '结果未知（未自动重试）';
  if (op.state === 'succeeded') return action === 'close' && op.result && op.result.alreadyStopped ? '通道本已停止' : `✓ 已${verb}`;
  if (op.state === 'cancelled') return `已取消${verb}`;
  return `✕ ${verb}失败：${(op.error && op.error.message) || '未知错误'}`;
}

async function primary() {
  const ch = channelById(S.selectedChannelId);
  if (!ch || posting.has(ch.id) || sendLock()) return;
  const action = (PRIMARY[(runtime(ch.id) || {}).state || 'stopped'] || [])[1];
  if (!action) return;
  posting.add(ch.id);
  note(ch.id, action === 'open' ? '正在提交打开…' : '正在提交关闭…');
  try {
    const { status, data } = await api('POST', `/channels/${seg(ch.id)}/${action}`);
    if (status === 202) note(ch.id, '已排队');
    track(data.operation, (op) => note(ch.id, opText(action, op)));
  } catch (e) {
    note(ch.id, `✕ ${action === 'open' ? '打开' : '关闭'}失败：${errorText(e)}`);
  } finally {
    posting.delete(ch.id);
    render();
  }
}

async function remove() {
  const ch = channelById(S.selectedChannelId);
  if (!ch) return;
  const ok = await confirmDialog({
    title: '删除通道', message: '通道定义将从当前工程中移除；保存工程后才写入文件。',
    rows: [['通道', channelName(ch)], ['类型', TYPE_TEXT[ch.type] || ch.type], ['参数', channelSummary(ch)]], confirmText: '删除',
  });
  if (!ok) return;
  try {
    await api('DELETE', `/channels/${seg(ch.id)}?expectedRevision=${seg(S.projectRevision)}`);
    deletedId = ch.id;
    render();
  } catch (e) { note(ch.id, `✕ 删除失败：${errorText(e)}`); }
}

async function refreshPorts() {
  setText($('port-note'), '正在刷新…');
  try {
    const { data } = await api('GET', '/serial-ports');
    const ports = data.ports || [];
    $('port-list').replaceChildren(...ports.map((p) => el('li', {}, el('span', { class: 'mono', text: p.portName }),
      el('span', { class: 'sub', text: p.friendlyName || '' }),
      el('button', { type: 'button', class: 'small', onclick: () => openChannelDialog({ type: 'serial', portName: p.portName }) }, `添加 ${p.portName}`))));
    setText($('port-note'), ports.length ? `发现 ${ports.length} 个串口` : '未发现串口：检查连接线和驱动后再刷新');
  } catch (e) { setText($('port-note'), `✕ 刷新失败：${errorText(e)}`); }
}

export function initChannels() {
  $('btn-primary').addEventListener('click', primary);
  $('btn-delete').addEventListener('click', remove);
  $('btn-edit').addEventListener('click', () => { const ch = channelById(S.selectedChannelId); if (ch) openChannelDialog({ channel: ch }); });
  for (const id of ['btn-add-channel', 'btn-add-channel-empty']) $(id).addEventListener('click', () => openChannelDialog({}));
  $('btn-refresh-ports').addEventListener('click', refreshPorts);
  $('peer-select').addEventListener('change', (e) => {
    if (e.target.value) peerSel.set(S.selectedChannelId, e.target.value); else peerSel.delete(S.selectedChannelId);
    emit('peerSelect', S.selectedChannelId);
  });
  for (const t of ['project', 'runtime', 'selection', 'sync', 'counters']) on(t, render);
  render();
}

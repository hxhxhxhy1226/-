// analysis.js: 数据分析 (ARCHITECTURE.md #ui 终端与分析, docs/API.md §3, §11). Counters come
// from the snapshot plus data events. Saved filters and parser bindings are project
// settings: PUT /projects/settings replaces the whole list, and the page redraws from the
// project.updated event rather than from its own copy. 波形首版未提供.
import { $, el, option, fmtCount, newId, onFrame, replaceKeepFocus } from './util.js';
import { S, on, emit, channels, channelById, runtime } from './state.js';
import { TYPE_TEXT, channelName, channelSummary, stateView } from './labels.js';
import { commitSettings } from './ops.js';
import { applyTerminalFilter } from './terminal.js';

const DIR_TEXT = { both: '双向', rx: '只看接收 RX', tx: '只看发送 TX' };
const PROTOCOL = { rtu: 'modbusRtu', tcp: 'modbusTcp' };
const PROTOCOL_TEXT = { modbusRtu: 'Modbus RTU', modbusTcp: 'Modbus TCP' };
const counterRows = new Map(); // channelId -> {tr, cells}

const list = (k) => (S.project && Array.isArray(S.project[k]) ? S.project[k] : []);
const setText = (n, t) => { if (n.textContent !== t) n.textContent = t; };

// ---- counters (updated in place; no focusable content) ----
function counterRow() {
  const ico = el('span', { class: 'ico', 'aria-hidden': 'true' });
  const st = el('span');
  const cells = [el('th', { scope: 'row' }), el('td', { class: 'state' }, ico, st)];
  for (let i = 0; i < 4; i++) cells.push(el('td', { class: 'num mono' }));
  return { tr: el('tr', {}, cells), cells, ico, st };
}

const renderCounters = onFrame(() => {
  const body = $('an-counters');
  for (const [id, r] of counterRows) if (!channelById(id)) { r.tr.remove(); counterRows.delete(id); }
  channels().forEach((ch, i) => {
    let r = counterRows.get(ch.id);
    if (!r) { r = counterRow(); counterRows.set(ch.id, r); }
    if (body.children[i] !== r.tr) body.insertBefore(r.tr, body.children[i] || null);
    const c = S.counters.get(ch.id) || {};
    const sv = stateView(ch, runtime(ch.id));
    setText(r.cells[0], channelName(ch));
    setText(r.ico, sv.icon);
    r.ico.className = `ico st-${sv.state}`;
    setText(r.st, sv.text);
    [c.rxBytes, c.txBytes, c.rxEvents, c.txEvents].forEach((v, k) => setText(r.cells[k + 2], fmtCount(v)));
  });
  $('an-counters-empty').hidden = channels().length > 0;
});

const commit = (patch, noteId, okText) => commitSettings(patch, $(noteId), okText);

// ---- saved filters ----
function renderFilterForm() {
  const sel = $('flt-channel');
  const keep = sel.value;
  sel.replaceChildren(option('', '全部通道'), ...channels().map((c) => option(c.id, channelName(c))));
  sel.value = channelById(keep) ? keep : '';
}

function renderFilters() {
  const fl = list('filters');
  replaceKeepFocus($('an-filters'), fl.map((f) => {
    const ch = f.channelId ? channelById(f.channelId) : null;
    return el('li', { class: 'item' },
      el('span', { class: 'txt' }, el('span', { class: 'nm', text: f.name || f.id }),
        el('span', { class: 'sub', text: `${DIR_TEXT[f.direction] || f.direction} · ${ch ? channelName(ch) : '全部通道'}` })),
      el('span', { class: 'actions' },
        el('button', { type: 'button', dataset: { key: `${f.id}:apply` }, onclick: () => { applyTerminalFilter(f); emit('view', 'terminal'); } }, '应用到终端'),
        el('button', { type: 'button', dataset: { key: `${f.id}:del` }, 'aria-label': `删除筛选 ${f.name || f.id}`, onclick: () => removeFilter(f) }, '删除')));
  }), $('flt-name'));
  $('an-filters-empty').hidden = fl.length > 0;
}

async function addFilter(e) {
  e.preventDefault(); // never a native form submission
  const direction = $('flt-dir').value;
  const ch = channelById($('flt-channel').value);
  // Names are limited to 200 characters (code points) and a channel name alone may use all of them.
  const name = $('flt-name').value.trim()
    || Array.from([DIR_TEXT[direction], ch ? channelName(ch) : '全部通道'].join(' · ')).slice(0, 200).join('');
  const f = { id: newId('flt', list('filters')), name, direction };
  if (ch) f.channelId = ch.id;
  if (await commit({ filters: [...list('filters'), f] }, 'flt-note', `已添加筛选“${name}”`)) $('flt-name').value = '';
}

function removeFilter(f) {
  commit({ filters: list('filters').filter((x) => x.id !== f.id) }, 'flt-note', `已删除筛选“${f.name || f.id}”`);
}

// ---- parser bindings: one per channel, only where the backend can observe Modbus ----
function parserFor(ch) {
  const t = (S.capabilities.modbusObserve || {})[ch.type];
  if (!t) return { reason: `${TYPE_TEXT[ch.type] || ch.type}首版不支持 Modbus 解析` };
  if (t === 'rtu' && Number(ch.settings.dataBits) !== 8) return { reason: 'Modbus RTU 须为 8 数据位，请先编辑通道' };
  return { protocol: PROTOCOL[t] };
}

function renderParsers() {
  const ps = list('parsers');
  replaceKeepFocus($('an-parsers'), channels().map((ch) => {
    const cur = ps.find((p) => p.channelId === ch.id);
    const c = parserFor(ch);
    const proto = (cur && cur.protocol) || c.protocol;
    const cell = proto
      ? el('label', { class: 'check' }, el('input', {
        type: 'checkbox', checked: !!cur, dataset: { key: `par:${ch.id}` },
        onchange: (e) => setParser(ch, e.target.checked ? proto : null, e.target),
      }), `解析为 ${PROTOCOL_TEXT[proto] || proto}`)
      : el('span', { class: 'sub', text: `⊘ ${c.reason}` });
    return el('tr', {}, el('th', { scope: 'row', text: channelName(ch) }),
      el('td', { text: `${TYPE_TEXT[ch.type] || ch.type} · ${channelSummary(ch)}` }), el('td', {}, cell));
  }), $('an-parsers-title'));
  $('an-parsers-empty').hidden = channels().length > 0;
}

async function setParser(ch, protocol, box) {
  const all = list('parsers');
  const cur = all.find((p) => p.channelId === ch.id);
  const next = all.filter((p) => p.channelId !== ch.id);
  if (protocol) next.push({ id: cur ? cur.id : newId('par', all), channelId: ch.id, protocol });
  const ok = await commit({ parsers: next }, 'an-parsers-note',
    protocol ? `${channelName(ch)} 已绑定 ${PROTOCOL_TEXT[protocol]} 解析` : `${channelName(ch)} 已取消解析`);
  if (!ok && box.isConnected) box.checked = !!cur; // show what the project really holds
}

export function initAnalysis() {
  $('form-filter').addEventListener('submit', addFilter);
  on('counters', renderCounters);
  on('runtime', renderCounters);
  on('project', () => { renderCounters(); renderFilterForm(); renderFilters(); renderParsers(); });
  renderCounters();
  renderFilterForm();
  renderFilters();
  renderParsers();
}

// modbus.js: Modbus 主站请求 (docs/API.md §8, ARCHITECTURE.md Modbus 规则). 预览只组帧、
// 不发送；写功能码先由用户确认通道、站号、地址和数值；结果只在操作终态后显示，超时不重试。
import { $, el, intField, hex2, hex4, toHex, fmtElapsed, onFrame } from './util.js';
import { api, seg, errorText } from './api.js';
import { S, on, channelById, runtime, sendLock, isLocked } from './state.js';
import { DISABLED, TYPE_TEXT, FC_NAME, EXCEPTION_NAME, fcHex, channelName, channelSummary } from './labels.js';
import { track, writtenText } from './ops.js';
import { confirmDialog } from './dialogs.js';

const WRITE_FC = new Set([5, 6, 15, 16]);
const ROWS = { 'mb-row-qty': [1, 2, 3, 4], 'mb-row-coil': [5], 'mb-row-value': [6], 'mb-row-values': [15, 16] };
const results = new Map(); // channelId -> {tone, head, lines}
let posting = false;
let previewVersion = 0;

function invalidatePreview() {
  previewVersion++;
  $('mb-preview-out').replaceChildren();
}

const fc = () => Number($('mb-fc').value);
const transportOf = (ch) => (ch && (S.capabilities.modbusRequests || {})[ch.type]) || null;
const unitLabel = (t) => (t === 'tcp' ? 'Unit ID' : '站号');
const dl = (rows) => el('dl', { class: 'kv-list' }, rows.map(([k, v]) => el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono', text: v }))));

// Why preview / send are unavailable (API.md §8, §13); preview does not need `running`.
function reasons() {
  const ch = channelById(S.selectedChannelId);
  const lock = sendLock();
  const hard = lock && lock !== DISABLED.syncing ? lock
    : !ch ? DISABLED.noChannel
      : !transportOf(ch) ? `${DISABLED.unsupported}（${TYPE_TEXT[ch.type]}通道不能发起 Modbus 请求）`
        : ch.type === 'serial' && Number(ch.settings.dataBits) !== 8 ? 'Modbus RTU 须为 8 数据位，请先编辑通道' : null;
  if (hard) return { ch, preview: hard, send: hard };
  const rt = runtime(ch.id);
  const send = lock || (!rt || rt.state !== 'running' ? DISABLED.notRunning : rt.modbusBusy ? DISABLED.modbusBusy : posting ? '正在提交' : null);
  return { ch, preview: null, send };
}

// Request body from the form, or throws {id, error}. Only fields of this FC are included.
function build(transport) {
  const f = fc();
  const fail = (id, error) => { throw { id, error }; };
  const int = (id, min, max, label) => {
    const r = intField($(id).value, min, max, label, { hex: true });
    if (r.error) fail(id, r.error);
    return r.value;
  };
  const body = { unitId: transport === 'tcp' ? int('mb-unit', 0, 255, 'Unit ID') : int('mb-unit', 1, 247, '站号'), functionCode: f, address: int('mb-addr', 0, 65535, '地址') };
  let qty = 1;
  if (f <= 4) qty = body.quantity = int('mb-qty', 1, f <= 2 ? 2000 : 125, '数量');
  else if (f === 5) body.value = $('mb-coil').value === 'on';
  else if (f === 6) body.value = int('mb-value', 0, 65535, '数值');
  else {
    const toks = $('mb-values').value.split(/[\s,，]+/).filter(Boolean);
    const max = f === 15 ? 1968 : 123;
    if (!toks.length || toks.length > max) fail('mb-values', `数值须为 1–${max} 项`);
    body.values = toks.map((t, i) => {
      if (f === 15) return t === '1' ? true : t === '0' ? false : fail('mb-values', `第 ${i + 1} 项须为 0 或 1`);
      const r = intField(t, 0, 65535, `第 ${i + 1} 项`, { hex: true });
      return r.error ? fail('mb-values', r.error) : r.value;
    });
    qty = toks.length;
  }
  if (body.address + qty > 65536) fail('mb-addr', `地址加数量不能超过 65536（当前 ${body.address + qty}）`);
  body.timeoutMs = int('mb-timeout', 1, 60000, '应答超时');
  if ($('mb-maxresp').value.trim()) body.maxResponseMs = int('mb-maxresp', 1, 60000, '设备最大应答时间');
  return body;
}

function valuesText(b) {
  if (b.functionCode === 5) return b.value ? 'ON（FF00）' : 'OFF（0000）';
  if (b.functionCode === 6) return `${b.value}（0x${hex4(b.value)}）`;
  if (b.functionCode === 15) return `${b.values.length} 个线圈：${b.values.map((v) => (v ? 1 : 0)).join(' ')}`;
  return `${b.values.length} 个寄存器：${b.values.join(', ')}`;
}

function outcome(op) {
  if (!op) return { tone: 'warn', head: '结果未知（未自动重发）', lines: [] };
  const r = op.result || {};
  const e = op.error || {};
  const lines = [];
  if (r.requestAdu) lines.push(['请求', r.requestAdu]);
  if (r.responseAdu) lines.push(['应答', r.responseAdu]);
  if (r.transactionId != null) lines.push(['事务 ID', String(r.transactionId)]);
  lines.push(['写出', writtenText(op)]);
  if (op.state === 'succeeded') {
    if (r.registers) lines.push(['寄存器', r.registers.join(', ')], ['Hex', r.registers.map(hex4).join(' ')]);
    if (r.bits) lines.push(['位', r.bits.map((v) => (v ? 1 : 0)).join(' ')]);
    if (r.echo) lines.push(['回显', 'value' in r.echo ? `地址 ${r.echo.address} 值 ${typeof r.echo.value === 'boolean' ? (r.echo.value ? 'ON' : 'OFF') : r.echo.value}` : `地址 ${r.echo.address} 数量 ${r.echo.quantity}`]);
    if (r.elapsedUs) lines.push(['耗时', fmtElapsed(r.elapsedUs)]);
    return { tone: 'good', head: '✓ 匹配到设备响应', lines };
  }
  if (op.state === 'cancelled') return { tone: 'warn', head: '已取消（未自动重试）', lines };
  if (e.code === 'modbus_exception') {
    const code = Number(e.exceptionCode ?? r.exceptionCode);
    return { tone: 'bad', head: `✕ 异常响应：${hex2(code)} ${e.exceptionName || EXCEPTION_NAME[code] || '未知异常'}`, lines };
  }
  if (e.code === 'timeout') return { tone: 'warn', head: '✕ 未收到匹配应答（未自动重试）', lines };
  if (e.code === 'ambiguous_response') return { tone: 'warn', head: '? 应答无法确定归属（未自动重试）', lines };
  return { tone: 'bad', head: `✕ 失败：${e.message || e.code || '未知错误'}（未自动重试）`, lines };
}

function setResult(id, res) { results.set(id, res); update(); }

function formError(x) {
  $('mb-error').textContent = x ? `✕ ${x.error}` : '';
  $('mb-error').hidden = !x;
  for (const c of $('form-mb').querySelectorAll('[aria-invalid]')) c.removeAttribute('aria-invalid');
  if (x && x.id) { $(x.id).setAttribute('aria-invalid', 'true'); $(x.id).focus(); }
}

async function run(preview) {
  const why = reasons();
  if (preview ? why.preview : why.send) return; // the reason is shown next to the buttons
  const { ch } = why;
  let body;
  try { body = build(transportOf(ch)); formError(null); } catch (x) { formError(x); return; }
  const path = `/channels/${seg(ch.id)}/modbus/requests`;
  if (preview) {
    const version = ++previewVersion;
    try {
      const p = (await api('POST', path, { ...body, preview: true })).data.preview;
      if (version !== previewVersion || isLocked()) return;
      const rows = [['ADU', p.adu], ['PDU', p.pdu], ['说明', p.summary]];
      if (p.transactionIdPlaceholder) rows.push(['事务 ID', '00 00 为占位，实际值见发出后的帧记录']);
      $('mb-preview-out').replaceChildren(el('p', { class: 'hint', text: '预览只组帧，未发送任何字节' }), dl(rows));
    } catch (e) {
      if (version === previewVersion && !isLocked()) $('mb-preview-out').replaceChildren(el('p', { class: 'res-head bad', text: `✕ 预览失败：${errorText(e)}` }));
    }
    return;
  }
  if (WRITE_FC.has(body.functionCode)) {
    const confirmedChannel = JSON.stringify(ch);
    const ok = await confirmDialog({
      title: '确认写入设备', message: '将向设备写入以下数值。未收到应答时不会自动重试。', confirmText: '写入',
      rows: [['通道', `${channelName(ch)}（${channelSummary(ch)}）`], [unitLabel(transportOf(ch)), String(body.unitId)],
        ['功能码', `${fcHex(body.functionCode)} ${FC_NAME[body.functionCode]}`], ['起始地址', `${body.address}（0x${hex4(body.address)}）`], ['数值', valuesText(body)]],
    });
    if (!ok) return;
    // Another page may edit/load the project while the confirmation is open.
    // The confirmation must still describe the exact channel receiving the write.
    const current = channelById(ch.id);
    const reason = S.selectedChannelId !== ch.id || JSON.stringify(current) !== confirmedChannel
      ? '目标通道已变化，请重新确认' : reasons().send;
    if (reason) { setResult(ch.id, { tone: 'warn', head: `⊘ 未发送：${reason}`, lines: [] }); return; }
    body.confirmed = true;
  }
  posting = true;
  setResult(ch.id, { tone: 'plain', head: '正在提交…', lines: [] });
  try {
    const { status, data } = await api('POST', path, body);
    if (status === 202) setResult(ch.id, { tone: 'plain', head: '已排队', lines: [] });
    track(data.operation, (op) => setResult(ch.id, outcome(op)));
  } catch (e) {
    setResult(ch.id, { tone: 'bad', head: e.status === 0 ? `结果未知：${errorText(e)}（未自动重发）` : `✕ 未发送：${errorText(e)}`, lines: [] });
  } finally { posting = false; update(); }
}

function crc16Modbus(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
  }
  return [crc & 0xff, (crc >>> 8) & 0xff];
}

function updateLiveFrameBox(transport) {
  const hexBox = $('mb-frame-hex');
  const subBox = $('mb-frame-sub');
  if (!hexBox || !subBox) return;
  const mode = transport || 'rtu';
  try {
    const b = build(mode);
    const pdu = [b.functionCode, (b.address >>> 8) & 0xff, b.address & 0xff];
    if (b.functionCode <= 4) pdu.push((b.quantity >>> 8) & 0xff, b.quantity & 0xff);
    else if (b.functionCode === 5) pdu.push(b.value ? 0xff : 0x00, 0x00);
    else if (b.functionCode === 6) pdu.push((b.value >>> 8) & 0xff, b.value & 0xff);
    else if (b.functionCode === 15) {
      const n = b.values.length;
      const byteLen = Math.ceil(n / 8);
      pdu.push((n >>> 8) & 0xff, n & 0xff, byteLen);
      for (let i = 0; i < byteLen; i++) {
        let mask = 0;
        for (let bit = 0; bit < 8 && i * 8 + bit < n; bit++) if (b.values[i * 8 + bit]) mask |= 1 << bit;
        pdu.push(mask);
      }
    } else if (b.functionCode === 16) {
      const n = b.values.length;
      pdu.push((n >>> 8) & 0xff, n & 0xff, n * 2);
      for (const v of b.values) pdu.push((v >>> 8) & 0xff, v & 0xff);
    }
    if (mode === 'tcp') {
      const len = 1 + pdu.length;
      const adu = [0, 0, 0, 0, (len >>> 8) & 0xff, len & 0xff, b.unitId, ...pdu];
      hexBox.textContent = toHex(Uint8Array.from(adu));
      subBox.textContent = 'Modbus TCP · 事务 ID 00 00 为占位，实发由后端分配';
    } else {
      const body = [b.unitId, ...pdu];
      const adu = [...body, ...crc16Modbus(body)];
      hexBox.textContent = toHex(Uint8Array.from(adu));
      subBox.textContent = 'Modbus RTU · CRC16 自动计算，预览不写入通道';
    }
  } catch (err) {
    hexBox.textContent = '—';
    subBox.textContent = err && err.error ? err.error : '请填写合法参数查看报文帧';
  }
}

const update = onFrame(() => {
  const why = reasons();
  const t = transportOf(why.ch);
  for (const [id, fcs] of Object.entries(ROWS)) $(id).hidden = !fcs.includes(fc());
  $('mb-target').textContent = why.ch ? `${channelName(why.ch)} · ${t === 'tcp' ? 'Modbus TCP' : t === 'rtu' ? 'Modbus RTU' : TYPE_TEXT[why.ch.type]}` : DISABLED.noChannel;
  $('mb-unit-hint').textContent = t === 'tcp' ? 'Unit ID 0–255；事务 ID 由后端分配' : '站号 1–247（0 为广播，首版禁用）';
  $('mb-preview').setAttribute('aria-disabled', String(!!why.preview));
  $('mb-send').setAttribute('aria-disabled', String(!!why.send));
  $('mb-send').textContent = WRITE_FC.has(fc()) ? '写入…' : '发送';
  $('mb-send-reason').hidden = !why.send;
  $('mb-send-reason').textContent = why.send ? `⊘ 不可发送：${why.send}` : '';
  updateLiveFrameBox(t);
  const res = results.get(S.selectedChannelId);
  $('mb-result').replaceChildren(...(res ? [el('p', { class: `res-head ${res.tone}`, text: res.head }), dl(res.lines)] : []));
});

export function initModbus() {
  $('form-mb').addEventListener('submit', (e) => e.preventDefault()); // Enter never sends; use the buttons
  $('form-mb').addEventListener('input', () => { invalidatePreview(); update(); }); // a preview must match the form
  $('form-mb').addEventListener('change', () => { invalidatePreview(); update(); });
  $('mb-fc').addEventListener('change', update);
  $('mb-preview').addEventListener('click', () => run(true));
  $('mb-send').addEventListener('click', () => run(false));
  for (const t of ['selection', 'runtime', 'sync', 'project']) on(t, update);
  on('selection', () => { invalidatePreview(); formError(null); });
  on('project', invalidatePreview);
  on('sync', () => { if (isLocked()) invalidatePreview(); });
  update();
}

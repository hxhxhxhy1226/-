// channel-dialog.js: 两步式添加/编辑通道 (docs/API.md §4, §5).
// Step 1 selects from the 5 backend-supported channel types; Step 2 configures parameters.
// Editing an existing channel or pre-filling a port jumps straight to Step 2.
import { $, el, svgEl, intField, toast } from './util.js';
import { api, seg, errorText } from './api.js';
import { S, emit, select, isLocked } from './state.js';
import { TYPE_TEXT, TYPE_DESC, TYPE_ICON_SHAPES } from './labels.js';
import { openDialog, closeDialog } from './dialogs.js';

const TYPES = ['serial', 'jlinkRtt', 'tcpClient', 'tcpServer', 'udp'];
const BAUD_PRESETS = new Set(['1200', '2400', '4800', '9600', '19200', '38400', '57600', '115200', '230400', '460800', '921600', '1000000', '1500000', '2000000']);
const RTT_SPEED_PRESETS = new Set(['100', '500', '1000', '2000', '4000', '8000', '12000', '20000', '50000']);
const CUSTOM_FIELDS = {
  'ch-baud': { presets: BAUD_PRESETS, input: 'ch-baud-custom' },
  'ch-rtt-speed': { presets: RTT_SPEED_PRESETS, input: 'ch-rtt-speed-custom' },
};
const FIELDS = {
  serial: { portName: 'ch-port', baudRate: 'ch-baud', dataBits: 'ch-databits', parity: 'ch-parity', stopBits: 'ch-stopbits', flowControl: 'ch-flow' },
  tcpClient: { host: 'ch-host', port: 'ch-tport', connectTimeoutMs: 'ch-ctimeout' },
  tcpServer: { localAddress: 'ch-saddr', localPort: 'ch-sport' },
  udp: { localAddress: 'ch-uaddr', localPort: 'ch-uport', remoteAddress: 'ch-raddr', remotePort: 'ch-rport' },
  'rtt-usb': { device: 'ch-rtt-device', interface: 'ch-rtt-interface', speedKHz: 'ch-rtt-speed', serialNumber: 'ch-rtt-serial', rttAddress: 'ch-rtt-addr', connectTimeoutMs: 'ch-rtt-usb-timeout' },
  'rtt-bridge': { host: 'ch-rtt-host', port: 'ch-rtt-port', rttAddress: 'ch-rtt-bridge-addr', connectTimeoutMs: 'ch-rtt-bridge-timeout' },
};
const COMMON = { displayName: 'ch-name', type: 'ch-type' };
const DEFAULTS = {
  serial: { portName: '', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' },
  tcpClient: { host: '', port: '', connectTimeoutMs: 3000 },
  tcpServer: { localAddress: '127.0.0.1', localPort: '' },
  udp: { localAddress: '127.0.0.1', localPort: '', remoteAddress: '', remotePort: '' },
  'rtt-usb': { device: '', interface: 'SWD', speedKHz: 4000, serialNumber: '', rttAddress: '', connectTimeoutMs: 10000 },
  'rtt-bridge': { host: '127.0.0.1', port: 19021, rttAddress: '', connectTimeoutMs: 3000 },
};
const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);
const isIp = (s) => IPV4.test(s) || (s.includes(':') && /^[0-9A-Fa-f:.]+$/.test(s));
const isHost = (s) => isIp(s) || (s.length > 0 && s.length <= 253 && !s.endsWith('.') &&
  s.split('.').every((label) => /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/.test(label)));

function isValidRttAddress(raw) {
  const m = /^0[xX]([0-9A-Fa-f]{1,8})(?: 0[xX]([0-9A-Fa-f]{1,8}))?$/.exec(raw);
  if (!m) return false;
  if (m[2] !== undefined && /^0+$/.test(m[2])) return false;
  return true;
}

let editing = null; // channel being edited; null while adding
let saving = false;
let dialogVersion = 0;
let step = 1;
const typeCards = new Map();

const type = () => $('ch-type').value;
const fieldGroup = () => (type() === 'jlinkRtt' ? `rtt-${$('ch-rtt-mode').value}` : type());

function syncTypeCards() {
  const cur = type();
  for (const [t, card] of typeCards) {
    const active = t === cur;
    card.classList.toggle('sel', active);
    card.setAttribute('aria-pressed', String(active));
  }
}

function updateDialogTitle() {
  const label = TYPE_TEXT[type()] || type();
  $('chdlg-title').textContent = editing ? '编辑通道' : (step === 1 ? '添加通道' : `配置 ${label}`);
  const sub = $('chdlg-sub');
  if (sub) {
    sub.textContent = editing
      ? '修改通道连接参数（通道处于停止态时生效）'
      : (step === 1 ? '选择一种通讯接口类型' : '填写连接参数，稍后可随时修改');
  }
}

function setStep(nextStep) {
  step = nextStep;
  const s1 = $('ch-step1');
  const s2 = $('ch-step2');
  const stepsBar = $('ch-steps');
  const ind1 = $('ch-step-ind-1');
  const ind2 = $('ch-step-ind-2');
  const backBtn = $('ch-back');
  const nextBtn = $('ch-next');
  const saveBtn = $('ch-save');
  if (s1) s1.hidden = step !== 1;
  if (s2) s2.hidden = step !== 2;
  if (stepsBar) stepsBar.hidden = !!editing;
  if (ind1) {
    ind1.classList.toggle('on', step === 1);
    ind1.classList.toggle('done', step === 2);
  }
  if (ind2) ind2.classList.toggle('on', step === 2);
  if (backBtn) backBtn.hidden = !!editing || step !== 2;
  if (nextBtn) nextBtn.hidden = !!editing || step !== 1;
  if (saveBtn) {
    saveBtn.hidden = !editing && step !== 2;
    saveBtn.textContent = editing ? '保存' : '添加通道';
  }
  updateDialogTitle();
}

function showType() {
  for (const t of TYPES) $(`fs-${t}`).hidden = t !== type();
  $('ch-rtt-usb').hidden = $('ch-rtt-mode').value !== 'usb';
  $('ch-rtt-bridge').hidden = $('ch-rtt-mode').value !== 'bridge';
  syncCustomInputs();
  syncTypeCards();
  updateDialogTitle();
}

function syncCustomInputs() {
  for (const [selId, cfg] of Object.entries(CUSTOM_FIELDS)) {
    const customNode = $(cfg.input);
    if (customNode) customNode.hidden = $(selId).value !== 'custom';
  }
}

function setSelectOrCustom(selId, raw) {
  const cfg = CUSTOM_FIELDS[selId];
  const val = raw == null ? '' : String(raw);
  const customNode = $(cfg.input);
  if (cfg.presets.has(val)) {
    $(selId).value = val;
    if (customNode) customNode.value = '';
  } else {
    $(selId).value = 'custom';
    if (customNode) customNode.value = val;
  }
}

function fill(ch, opts) {
  $('ch-type').value = ch ? ch.type : opts.type || 'serial';
  $('ch-rtt-mode').value = ch && ch.type === 'jlinkRtt' ? ch.settings.mode : 'usb';
  for (const [t, fields] of Object.entries(FIELDS)) {
    const s = { ...DEFAULTS[t], ...(ch && fieldGroup() === t ? ch.settings : {}) };
    if (t === 'serial' && opts.portName) s.portName = opts.portName;
    for (const [k, id] of Object.entries(fields)) {
      const node = $(id);
      if (!node) continue;
      if (CUSTOM_FIELDS[id]) setSelectOrCustom(id, s[k]);
      else node.value = s[k] == null ? '' : String(s[k]);
    }
  }
  $('ch-name').value = ch ? ch.displayName || '' : '';
}

// Settings for the chosen type, or throws {field, error}.
function collect(t) {
  const f = FIELDS[t];
  const s = {};
  const get = (k) => {
    const id = f[k];
    if (!id || !$(id)) return '';
    const cfg = CUSTOM_FIELDS[id];
    if (cfg && $(id).value === 'custom') return $(cfg.input).value.trim();
    return $(id).value.trim();
  };
  const fail = (k, error) => { throw { field: `settings.${k}`, error }; };
  const int = (k, min, max, label) => {
    const r = intField(get(k), min, max, label);
    if (r.error) fail(k, r.error);
    s[k] = r.value;
  };
  if (t === 'serial') {
    s.portName = get('portName').toUpperCase();
    if (!/^COM[1-9]\d{0,3}$/.test(s.portName)) fail('portName', '端口须为 COM1–COM9999，例如 COM3');
    int('baudRate', 1, 2147483647, '波特率');
    s.dataBits = Number(get('dataBits'));
    s.parity = get('parity');
    s.stopBits = Number(get('stopBits'));
    s.flowControl = get('flowControl');
    if (s.dataBits === 5 && s.stopBits === 2) fail('stopBits', '5 数据位不能配 2 停止位');
    if (s.dataBits > 5 && s.stopBits === 1.5) fail('stopBits', '6–8 数据位不能配 1.5 停止位');
  } else if (t === 'rtt-usb') {
    s.mode = 'usb';
    s.device = get('device');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(s.device)) fail('device', '请填写 J-Link 支持的目标芯片型号，如 STM32F407VG');
    s.interface = get('interface');
    if (!['SWD', 'JTAG'].includes(s.interface)) fail('interface', '请选择 SWD 或 JTAG');
    int('speedKHz', 1, 100000, '接口速度（kHz）');
    int('connectTimeoutMs', 1, 60000, '连接超时（毫秒）');
    const serial = get('serialNumber');
    if (serial) {
      if (!/^\d{1,10}$/.test(serial) || Number(serial) < 1 || Number(serial) > 4294967295) fail('serialNumber', '探针序列号须为 1–4294967295 范围内的十进制数字');
      s.serialNumber = serial;
    }
    const rttAddr = get('rttAddress').replace(/\s+/g, ' ');
    if (rttAddr) {
      if (!isValidRttAddress(rttAddr)) fail('rttAddress', '控制块地址须以 0x 开头，例如 0x20000400 或搜索区间 0x24000000 0x80000');
      s.rttAddress = rttAddr;
    }
  } else if (t === 'tcpClient' || t === 'rtt-bridge') {
    if (t === 'rtt-bridge') s.mode = 'bridge';
    s.host = get('host');
    if (!isHost(s.host)) fail('host', '主机须为合法的主机名或 IP，最多 253 个字符');
    int('port', 1, 65535, '端口');
    int('connectTimeoutMs', 1, 60000, '连接超时（毫秒）');
    if (t === 'rtt-bridge') {
      const rttAddr = get('rttAddress').replace(/\s+/g, ' ');
      if (rttAddr) {
        if (!isValidRttAddress(rttAddr)) fail('rttAddress', '控制块地址须以 0x 开头，例如 0x20000400 或搜索区间 0x24000000 0x80000');
        s.rttAddress = rttAddr;
      }
    }
  } else {
    s.localAddress = get('localAddress');
    if (!isIp(s.localAddress)) fail('localAddress', '本地地址须为 IP，如 127.0.0.1、0.0.0.0 或 ::');
    int('localPort', 0, 65535, '本地端口');
    if (t === 'udp' && (get('remoteAddress') || get('remotePort'))) {
      s.remoteAddress = get('remoteAddress');
      if (!s.remoteAddress) fail('remoteAddress', '远端地址和远端端口须同时填写');
      if (!isHost(s.remoteAddress)) fail('remoteAddress', '远端地址须为合法的主机名或 IP，最多 253 个字符');
      if (!get('remotePort')) fail('remotePort', '远端地址和远端端口须同时填写');
      int('remotePort', 1, 65535, '远端端口');
    }
  }
  return s;
}

const tokens = (c) => (c.getAttribute('aria-describedby') || '').split(/\s+/).filter((x) => x && x !== 'ch-error');

function clearError() {
  $('ch-error').hidden = true;
  for (const c of $('form-channel').querySelectorAll('[aria-invalid]')) {
    c.removeAttribute('aria-invalid');
    const rest = tokens(c);
    if (rest.length) c.setAttribute('aria-describedby', rest.join(' ')); else c.removeAttribute('aria-describedby');
  }
}

function showError(field, text, t) {
  if (step !== 2) setStep(2);
  const box = $('ch-error');
  const key = field && field.startsWith('settings.') ? field.slice(9) : null;
  let id = key === 'mode' ? 'ch-rtt-mode' : key ? (FIELDS[t] || {})[key] : COMMON[field];
  if (id && CUSTOM_FIELDS[id] && $(id).value === 'custom') id = CUSTOM_FIELDS[id].input;
  const c = id ? $(id) : null;
  const label = c && c.labels && c.labels[0] ? c.labels[0].textContent.trim() : '';
  // The server names the field by its path ("settings.host：…"); show the form's label instead.
  if (label && text.startsWith(`${field}：`)) text = `${label}：${text.slice(field.length + 1)}`;
  box.textContent = `✕ ${text}`;
  box.hidden = false;
  if (!c) return;
  c.setAttribute('aria-invalid', 'true');
  c.setAttribute('aria-describedby', [...tokens(c), 'ch-error'].join(' '));
  c.focus();
}

async function refreshPorts() {
  const note = $('ch-port-note');
  const chips = $('ch-port-chips');
  note.textContent = '正在刷新串口…';
  try {
    const { data } = await api('GET', '/serial-ports');
    const ports = data.ports || [];
    if (chips) {
      chips.hidden = !ports.length;
      chips.replaceChildren(...ports.map((p) => el('button', {
        type: 'button',
        class: 'port-chip',
        title: p.friendlyName || p.portName,
        onclick: () => { $('ch-port').value = p.portName; clearError(); },
      }, el('span', { class: 'mono', text: p.portName }),
      p.friendlyName && p.friendlyName !== p.portName ? el('span', { class: 'chip-desc', text: p.friendlyName.replace(/\s*\(COM\d+\)\s*$/i, '') }) : null)));
    }
    note.textContent = ports.length ? `发现 ${ports.length} 个串口，点击可直接填入：` : '未发现串口：检查连接线和驱动后再刷新';
  } catch (e) {
    if (chips) chips.hidden = true;
    note.textContent = `✕ 刷新失败：${errorText(e)}`;
  }
}

function advanceToStep2(focusField = 'ch-name') {
  clearError();
  setStep(2);
  showType();
  $(focusField).focus();
  if (type() === 'serial') refreshPorts();
}

function selectTypeFromCard(t) {
  $('ch-type').value = t;
  showType();
  clearError();
}

function buildTypeGrid() {
  const grid = $('ch-type-grid');
  if (!grid) return;
  typeCards.clear();
  const nodes = TYPES.map((t) => {
    const card = el('button', {
      type: 'button',
      class: 'type-card tcard',
      dataset: { type: t },
      'aria-pressed': 'false',
      onclick: () => selectTypeFromCard(t),
      ondblclick: () => { selectTypeFromCard(t); advanceToStep2(); },
    },
    el('span', { class: `tc-ico ch-type-ico ico-${t}` }, svgEl('0 0 24 24', TYPE_ICON_SHAPES[t])),
    el('b', { text: TYPE_TEXT[t] }),
    el('p', { text: TYPE_DESC[t] }));
    typeCards.set(t, card);
    return card;
  });
  grid.replaceChildren(...nodes);
}

async function submit(e) {
  e.preventDefault(); // never a native form submission (CSP form-action 'none')
  if (!editing && step === 1) {
    advanceToStep2();
    return;
  }
  if (saving) return;
  clearError();
  const t = type();
  const group = fieldGroup();
  let settings;
  try { settings = collect(group); } catch (x) { showError(x.field, x.error, group); return; }
  const body = { displayName: $('ch-name').value.trim(), type: t, settings, expectedRevision: S.projectRevision };
  const version = dialogVersion;
  saving = true;
  $('ch-save').setAttribute('aria-disabled', 'true');
  try {
    const { data } = editing ? await api('PUT', `/channels/${seg(editing.id)}`, body) : await api('POST', '/channels', body);
    if (version !== dialogVersion || isLocked()) return;
    closeDialog($('dlg-channel'));
    if (data && data.channel) select(data.channel.id);
    if (!editing && t === 'jlinkRtt') emit('view', 'terminal');
    toast(editing ? `${TYPE_TEXT[t] || t} 通道已更新` : `${TYPE_TEXT[t] || t} 通道已添加`);
  } catch (err) {
    if (version === dialogVersion && $('dlg-channel').open && !isLocked()) showError(err.field, errorText(err), group);
  } finally {
    saving = false;
    $('ch-save').setAttribute('aria-disabled', 'false');
  }
}

// opts: {channel} to edit, or {type, portName} to prefill a new channel.
export function openChannelDialog(opts = {}) {
  dialogVersion++;
  editing = opts.channel || null;
  fill(editing, opts);
  showType();
  clearError();
  const directConfig = !!(editing || opts.type || opts.portName || !$('ch-step1'));
  setStep(directConfig ? 2 : 1);
  openDialog($('dlg-channel'));
  if (step === 1) {
    const activeCard = typeCards.get(type());
    if (activeCard) activeCard.focus();
  } else {
    const initial = opts.portName ? 'ch-baud' : 'ch-name';
    $(initial).focus();
    if (type() === 'serial') refreshPorts();
  }
}

export function initChannelDialog() {
  buildTypeGrid();
  $('form-channel').addEventListener('submit', submit);
  $('ch-type').addEventListener('change', () => { showType(); clearError(); if (step === 2 && type() === 'serial') refreshPorts(); });
  $('ch-rtt-mode').addEventListener('change', () => { showType(); clearError(); });
  for (const [selId, cfg] of Object.entries(CUSTOM_FIELDS)) {
    $(selId).addEventListener('change', () => {
      syncCustomInputs();
      clearError();
      if ($(selId).value === 'custom' && $(cfg.input)) $(cfg.input).focus();
    });
  }
  $('ch-refresh-ports').addEventListener('click', refreshPorts);
  $('ch-cancel').addEventListener('click', () => closeDialog($('dlg-channel')));
  if ($('ch-close')) $('ch-close').addEventListener('click', () => closeDialog($('dlg-channel')));
  if ($('ch-next')) $('ch-next').addEventListener('click', () => advanceToStep2());
  if ($('ch-back')) {
    $('ch-back').addEventListener('click', () => {
      clearError();
      setStep(1);
      const activeCard = typeCards.get(type());
      if (activeCard) activeCard.focus();
    });
  }
}

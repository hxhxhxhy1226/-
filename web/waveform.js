// waveform.js: FireWater / JustFloat / CustomFrame 有界流式解析、5000 点环形历史、
// 高分屏 Canvas 可见且 dirty 时 RAF 合帧、缩放/平移/十字游标、CSV 与快捷调参。
// RAF 是调度方式，不代表已实测或保证 60 FPS；解析输出与绘制仍有临时分配。
import { $, el, option, b64ToBytes, parseHex, fmtTime, toast, downloadTextFile } from './util.js';
import { S, on, channels, channelById, runtime, isLocked } from './state.js';
import { channelName } from './labels.js';
import { buildFramePayload, computeChecksum } from './checksum.js';
import { currentFrameOptions, dispatchRawSend, captureSendTarget } from './sendbar.js';
import { getActiveMultiSendQuickSlots, sendMultiSlot } from './multisend.js';

export const WF_MAX_CHANNELS = 16;
export const WF_CAPACITY = 5000;
export const WF_MAX_STREAMS = 128; // TCP peers / UDP 来源的 LRU 上限，避免来源洪泛占满内存
export const FIREWATER_MAX_BUF = 8192;
const JUSTFLOAT_MAX_FRAME = WF_MAX_CHANNELS * 4 + 4;
const JUSTFLOAT_TAIL_WORD = 0x0000807f;
const FLOAT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export const WF_PALETTE = [
  '#007aff', '#ff3b30', '#34c759', '#ff9500',
  '#af52de', '#30b0c7', '#ff2d55', '#5856d6',
  '#00b894', '#e17055', '#0984e3', '#fdcb6e',
  '#6c5ce7', '#00cec9', '#d63031', '#636e72',
];

export const CUSTOM_FIELD_TYPES = {
  uint8: { size: 1, label: 'uint8', read: (dv, o) => dv.getUint8(o) },
  int8: { size: 1, label: 'int8', read: (dv, o) => dv.getInt8(o) },
  uint16_le: { size: 2, label: 'uint16 LE', read: (dv, o) => dv.getUint16(o, true) },
  int16_le: { size: 2, label: 'int16 LE', read: (dv, o) => dv.getInt16(o, true) },
  uint16_be: { size: 2, label: 'uint16 BE', read: (dv, o) => dv.getUint16(o, false) },
  int16_be: { size: 2, label: 'int16 BE', read: (dv, o) => dv.getInt16(o, false) },
  int32_le: { size: 4, label: 'int32 LE', read: (dv, o) => dv.getInt32(o, true) },
  float32_le: { size: 4, label: 'float32 LE', read: (dv, o) => dv.getFloat32(o, true) },
};

// ============================================================================
// 1. 纯流式协议解析引擎（零 DOM 依赖，可独立单测）
// ============================================================================

function parseFiniteFloat(token) {
  const s = token.trim();
  if (!s || !FLOAT_RE.test(s)) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

export function parseFireWaterLine(rawLine) {
  const line = String(rawLine ?? '').trim();
  if (!line) return null;
  let parts = line.split(',');
  if (parts.length > 1 && parts[parts.length - 1].trim() === '') parts.pop();
  if (!parts.length || parts.length > WF_MAX_CHANNELS) return null;

  // 模式 A: key=value（如 temp=25.4, pwm=800）
  if (parts.every((p) => p.includes('='))) {
    const values = [];
    const names = [];
    for (let i = 0; i < parts.length && values.length < WF_MAX_CHANNELS; i++) {
      const idx = parts[i].indexOf('=');
      const key = parts[i].slice(0, idx).trim();
      const val = parseFiniteFloat(parts[i].slice(idx + 1));
      if (val === null) return null;
      values.push(val);
      names.push(key.slice(0, 32) || null);
    }
    return values.length ? { values, names } : null;
  }

  // 模式 B: 每项均为 key:value（如 a:1.2, b:3.4）
  if (parts.length > 1 && parts.every((p) => p.includes(':'))) {
    const values = [];
    const names = [];
    for (let i = 0; i < parts.length && values.length < WF_MAX_CHANNELS; i++) {
      const idx = parts[i].indexOf(':');
      const key = parts[i].slice(0, idx).trim();
      const val = parseFiniteFloat(parts[i].slice(idx + 1));
      if (val === null) return null;
      values.push(val);
      names.push(key.slice(0, 32) || null);
    }
    return values.length ? { values, names } : null;
  }

  // 模式 C: VOFA+ 标准 prefix: v0, v1, v2 或纯 CSV v0, v1, v2
  let body = line;
  const colonIdx = line.indexOf(':');
  if (colonIdx !== -1) {
    const before = line.slice(0, colonIdx);
    if (!before.includes(',')) body = line.slice(colonIdx + 1).trim();
  }
  parts = body.split(',');
  if (parts.length > 1 && parts[parts.length - 1].trim() === '') parts.pop();
  if (!parts.length || parts.length > WF_MAX_CHANNELS) return null;

  const values = [];
  for (let i = 0; i < parts.length && values.length < WF_MAX_CHANNELS; i++) {
    const val = parseFiniteFloat(parts[i]);
    if (val === null) return null;
    values.push(val);
  }
  return values.length ? { values, names: null } : null;
}

export class FireWaterParser {
  constructor() {
    this.decoder = new TextDecoder('utf-8', { fatal: false });
    this._line = new Uint8Array(FIREWATER_MAX_BUF);
    this.reset();
  }
  reset() {
    this.length = 0;
    this.droppingLine = false;
  }
  // 残行按原始字节缓冲：UTF-8 字符即使拆成 1B 也只在完整行到达后解码一次。
  get pending() { return this.decoder.decode(this._line.subarray(0, this.length)); }
  discardPartial(forceBoundary = false) {
    if (forceBoundary || this.length || this.droppingLine) this.droppingLine = true;
    this.length = 0;
  }
  feed(bytes) {
    const out = [];
    if (!bytes || !bytes.length) return out;
    let start = 0;
    while (start < bytes.length) {
      const nl = bytes.indexOf(0x0a, start);
      const end = nl < 0 ? bytes.length : nl;
      const size = end - start;
      if (!this.droppingLine) {
        if (this.length + size > FIREWATER_MAX_BUF) {
          // 超长行的任何后缀均不是新行：一直丢弃到 LF，不能生成截断后的伪点。
          this.length = 0;
          this.droppingLine = true;
        } else {
          this._line.set(bytes.subarray(start, end), this.length);
          this.length += size;
        }
      }
      if (nl < 0) break;
      if (!this.droppingLine) {
        const parsed = parseFireWaterLine(this.decoder.decode(this._line.subarray(0, this.length)));
        if (parsed) out.push(parsed);
      }
      this.length = 0;
      this.droppingLine = false;
      start = nl + 1;
    }
    return out;
  }
}

export class JustFloatParser {
  constructor() {
    // 合法帧最多 16×4B 数据 + 4B 帧尾。过长帧只保留滚动帧尾状态，不截尾伪造帧。
    this._frame = new Uint8Array(JUSTFLOAT_MAX_FRAME);
    this._view = new DataView(this._frame.buffer);
    this.reset();
  }
  get buf() { return this._frame.subarray(0, this.length); }
  reset() {
    this.length = 0;
    this.tailWord = 0;
    this.tailSeen = 0;
    this.droppingFrame = false;
  }
  discardPartial(forceBoundary = false) {
    if (forceBoundary || this.length || this.droppingFrame) this.droppingFrame = true;
    this.length = 0;
    // 保留滚动的 4B 帧尾识别状态，跨暂停拆开的帧尾仍然可以正确重同步。
  }
  feed(bytes) {
    const out = [];
    if (!bytes || !bytes.length) return out;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      this.tailWord = ((this.tailWord << 8) | b) >>> 0;
      this.tailSeen = Math.min(4, this.tailSeen + 1);
      if (!this.droppingFrame) {
        if (this.length < this._frame.length) this._frame[this.length++] = b;
        else { this.length = 0; this.droppingFrame = true; }
      }
      if (this.tailSeen !== 4 || this.tailWord !== JUSTFLOAT_TAIL_WORD) continue;
      const frameLength = this.length - 4;
      if (!this.droppingFrame && frameLength >= 4 && frameLength % 4 === 0) {
        const values = [];
        let valid = true;
        for (let off = 0; off < frameLength; off += 4) {
          const v = this._view.getFloat32(off, true);
          if (!Number.isFinite(v)) { valid = false; break; }
          values.push(v);
        }
        if (valid) out.push({ values, names: null });
      }
      this.reset();
    }
    return out;
  }
}

export function defaultCustomFrameConfig() {
  return {
    headerHex: 'AA 55',
    frameLength: 6,
    checksum: '',
    checksumSkip: 2,
    fields: [
      { name: 'Cmd', offset: 2, type: 'uint8', scale: 1 },
      { name: 'Val', offset: 3, type: 'uint16_le', scale: 1 },
    ],
  };
}

function configNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !FLOAT_RE.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function validateCustomFrameConfig(config = defaultCustomFrameConfig()) {
  const bad = (error, field) => ({ ok: false, error, field, config: null, header: null });
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return bad('自定义帧配置须为对象', 'config');
  }
  const allowed = ['headerHex', 'frameLength', 'checksum', 'checksumSkip', 'fields'];
  if (Object.keys(config).some((k) => !allowed.includes(k))) return bad('自定义帧配置包含未知设置', 'config');
  const cfg = { ...defaultCustomFrameConfig(), ...config };
  if (typeof cfg.headerHex !== 'string' || cfg.headerHex.length > 256) return bad('帧头须为 1–32 字节 Hex', 'headerHex');
  const hdr = parseHex(cfg.headerHex);
  if (hdr.error) return bad(`帧头 Hex 无效：${hdr.error}`, 'headerHex');
  if (!hdr.bytes.length || hdr.bytes.length > 32) return bad('帧头须为 1–32 字节 Hex', 'headerHex');
  const frameLength = configNumber(cfg.frameLength);
  if (!Number.isInteger(frameLength) || frameLength < 1 || frameLength > 256) return bad('整帧长度须为 1–256 的整数', 'frameLength');
  if (!['', 'sum8', 'xor8', 'crc16_modbus', 'crc16_ccitt'].includes(cfg.checksum)) return bad('未知的自定义帧校验算法', 'checksum');
  const csLen = cfg.checksum ? (cfg.checksum === 'sum8' || cfg.checksum === 'xor8' ? 1 : 2) : 0;
  if (frameLength < hdr.bytes.length + csLen) return bad('整帧长度不能小于帧头与校验码长度之和', 'frameLength');
  const checksumSkip = configNumber(cfg.checksumSkip);
  if (!Number.isInteger(checksumSkip) || checksumSkip < 0 || checksumSkip > 32) return bad('校验跳过字节数须为 0–32 的整数', 'checksumSkip');
  if (csLen && checksumSkip >= frameLength - csLen) return bad('参与校验的数据不足：校验跳过字节数须小于校验前数据长度', 'checksumSkip');
  if (!Array.isArray(cfg.fields) || !cfg.fields.length || cfg.fields.length > 8) return bad('自定义帧须配置 1–8 个提取字段', 'fields');
  const fields = [];
  for (let i = 0; i < cfg.fields.length; i++) {
    const f = cfg.fields[i];
    const label = `字段 ${i + 1}`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return bad(`${label}须为对象`, `fields.${i}`);
    if (Object.keys(f).some((k) => !['name', 'offset', 'type', 'scale'].includes(k))) return bad(`${label}包含未知设置`, `fields.${i}`);
    if (f.name !== undefined && (typeof f.name !== 'string' || f.name.length > 32)) return bad(`${label}名称须为不超过 32 字符的文本`, `fields.${i}.name`);
    if (typeof f.type !== 'string' || !Object.hasOwn(CUSTOM_FIELD_TYPES, f.type)) return bad(`${label}类型无效，请选择受支持的数值类型`, `fields.${i}.type`);
    const offset = configNumber(f.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset + CUSTOM_FIELD_TYPES[f.type].size > frameLength) return bad(`${label}偏移须为非负整数，且提取范围不能超出整帧长度`, `fields.${i}.offset`);
    const scale = configNumber(f.scale);
    if (scale === null) return bad(`${label}缩放系数须为有限数值（允许 0）`, `fields.${i}.scale`);
    fields.push({ name: f.name?.trim() || `F${i}`, offset, type: f.type, scale });
  }
  return { ok: true, error: null, field: null, header: hdr.bytes,
    config: { headerHex: cfg.headerHex, frameLength, checksum: cfg.checksum, checksumSkip, fields } };
}

export class CustomFrameParser {
  constructor(config = defaultCustomFrameConfig()) { this.setConfig(config); }
  get buf() { return this._frame.subarray(0, this.length); }
  reset() { this.length = 0; this.headerMatch = 0; }
  discardPartial() { this.reset(); }
  setConfig(config) {
    const checked = validateCustomFrameConfig(config);
    this.configError = checked.error;
    this.headerError = checked.error; // 保留原有可检查属性；非法配置不继续沿用旧规则。
    this.header = checked.header || new Uint8Array(0);
    this.frameLength = checked.config?.frameLength || 0;
    this.checksum = checked.config?.checksum || '';
    this.checksumSkip = checked.config?.checksumSkip ?? 0;
    this.fields = checked.config?.fields || [];
    this._frame = new Uint8Array(this.frameLength);
    this._replay = new Uint8Array(this.frameLength);
    this._view = new DataView(this._frame.buffer);
    this._prefix = new Uint8Array(this.header.length);
    // KMP 帧头搜索：无帧头洪泛及 1B 拆包均只扫描新输入，不 concat / 重扫历史。
    for (let i = 1, j = 0; i < this.header.length; i++) {
      while (j && this.header[i] !== this.header[j]) j = this._prefix[j - 1];
      if (this.header[i] === this.header[j]) j++;
      this._prefix[i] = j;
    }
    this.reset();
    return checked;
  }
  _decodeFrame(out) {
    const csLen = this.checksum ? (this.checksum === 'sum8' || this.checksum === 'xor8' ? 1 : 2) : 0;
    if (csLen) {
      const res = computeChecksum(this._frame.subarray(0, this.frameLength - csLen), this.checksum, this.checksumSkip);
      if (res.error || res.suffix.some((b, i) => b !== this._frame[this.frameLength - csLen + i])) return false;
    }
    const values = [];
    const names = [];
    for (const f of this.fields) {
      const v = CUSTOM_FIELD_TYPES[f.type].read(this._view, f.offset) * f.scale;
      if (!Number.isFinite(v)) return false;
      values.push(v);
      names.push(f.name);
    }
    out.push({ values, names });
    return true;
  }
  _consume(b, out) {
    if (this.length) {
      this._frame[this.length++] = b;
    } else {
      while (this.headerMatch && b !== this.header[this.headerMatch]) this.headerMatch = this._prefix[this.headerMatch - 1];
      if (b === this.header[this.headerMatch]) this.headerMatch++;
      if (this.headerMatch !== this.header.length) return;
      this._frame.set(this.header);
      this.length = this.header.length;
      this.headerMatch = 0;
    }
    if (this.length < this.frameLength) return;
    if (this._decodeFrame(out)) { this.reset(); return; }
    // 校验/数值失败时从候选的第 2B 重搜，保住嵌在坏帧内的下一个合法帧头。
    // 回放最多 255B；剩余不足一整帧，不会递归完成另一候选或累积无界缓冲。
    this._replay.set(this._frame);
    this.reset();
    for (let i = 1; i < this.frameLength; i++) this._consume(this._replay[i], out);
  }
  feed(bytes) {
    const out = [];
    if (!bytes || !bytes.length || this.configError) return out;
    for (let i = 0; i < bytes.length; i++) this._consume(bytes[i], out);
    return out;
  }
}

// ============================================================================
// 2. 固定容量 Float64Array 环形缓冲区（5000 点上限，O(1) 写入、历史存储不扩容）
// ============================================================================

export class WaveformRing {
  constructor(capacity = WF_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > WF_CAPACITY) throw new RangeError('波形容量须为 1–5000 的整数');
    this.capacity = capacity;
    this.timestamps = new Float64Array(capacity);
    this.series = Array.from({ length: WF_MAX_CHANNELS }, () => new Float64Array(capacity).fill(NaN));
    this.active = new Array(WF_MAX_CHANNELS).fill(false);
    this.visible = new Array(WF_MAX_CHANNELS).fill(true);
    this.names = Array.from({ length: WF_MAX_CHANNELS }, (_, i) => `CH${i}`);
    this.latest = new Array(WF_MAX_CHANNELS).fill(NaN);
    this.min = new Array(WF_MAX_CHANNELS).fill(Infinity);
    this.max = new Array(WF_MAX_CHANNELS).fill(-Infinity);
    this.writeIndex = 0;
    this.count = 0;
    this.totalSamples = 0;
  }
  clear() {
    this.timestamps.fill(0);
    for (let c = 0; c < WF_MAX_CHANNELS; c++) {
      this.series[c].fill(NaN);
      this.active[c] = false;
      this.visible[c] = true;
      this.names[c] = `CH${c}`;
      this.latest[c] = NaN;
      this.min[c] = Infinity;
      this.max[c] = -Infinity;
    }
    this.writeIndex = 0;
    this.count = 0;
    this.totalSamples = 0;
  }
  push(values, names = null, timestampMs = Date.now()) {
    const n = Math.min(values?.length || 0, WF_MAX_CHANNELS);
    let hasValue = false;
    for (let c = 0; c < n; c++) if (Number.isFinite(values[c])) { hasValue = true; break; }
    if (!hasValue) return false;
    const idx = this.writeIndex;
    this.timestamps[idx] = Number.isFinite(timestampMs) ? timestampMs : Date.now();
    for (let c = 0; c < WF_MAX_CHANNELS; c++) {
      if (c < n && Number.isFinite(values[c])) {
        const v = values[c];
        this.series[c][idx] = v;
        this.active[c] = true;
        this.latest[c] = v;
        if (v < this.min[c]) this.min[c] = v;
        if (v > this.max[c]) this.max[c] = v;
        if (names && names[c]) this.names[c] = String(names[c]);
      } else {
        this.series[c][idx] = NaN;
      }
    }
    this.writeIndex = (idx + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
    this.totalSamples++;
    return true;
  }
  // 逻辑序号 logicalIdx ∈ [0, count - 1] 映射到物理环下标
  ringIndex(logicalIdx) {
    if (this.count < this.capacity) return logicalIdx;
    return (this.writeIndex + logicalIdx) % this.capacity;
  }
  activeChannels() {
    const list = [];
    for (let c = 0; c < WF_MAX_CHANNELS; c++) if (this.active[c]) list.push(c);
    return list;
  }
  toCsv() {
    const active = this.activeChannels();
    if (!active.length || this.count === 0) return '';
    const esc = (s) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const lines = [`sample_index,timestamp_ms,${active.map((c) => esc(this.names[c])).join(',')}`];
    const startSeq = this.totalSamples - this.count;
    for (let i = 0; i < this.count; i++) {
      const r = this.ringIndex(i);
      const row = [String(startSeq + i), String(Math.round(this.timestamps[r]))];
      for (const c of active) {
        const v = this.series[c][r];
        row.push(Number.isFinite(v) ? String(v) : '');
      }
      lines.push(row.join(','));
    }
    return `${lines.join('\n')}\n`;
  }
}

// ============================================================================
// 3. 视图状态、Canvas 高分屏示波器渲染与交互
// ============================================================================

const ring = new WaveformRing(WF_CAPACITY);
const parsers = new Map(); // source key -> { channelId, peerId, parser }，只保留当前协议
const resyncSources = new Map(); // 缺口释放解析器后，保留有界的“待协议边界”标记，不保留旧字节

let listenChannelId = ''; // '' 表示跟随当前选中通道；与发送目的地无关
let observedListenChannelId = null;
let observedInstanceId = S.instanceId;
let observedProjectEpoch = S.projectEpoch;
let protocol = 'firewater';
let windowPoints = 500;
let panOffset = 0;
let autoScale = true;
let yMinLock = -10;
let yMaxLock = 10;
let rangeError = '';
let paused = false;
let customConfig = defaultCustomFrameConfig();
let customValidation = validateCustomFrameConfig(customConfig);
let customSignature = JSON.stringify(customConfig);
let crosshair = null;
let dragging = null;
let dirty = true;
let toolbarDirty = true;
let rafId = 0;
let legendBuiltMask = '';
let canvasError = '';
let initialized = false;

export function waveformSourceKey(channelId, source = null) {
  if (typeof source?.peerId === 'string' && source.peerId) return JSON.stringify([channelId, 'peer', source.peerId]);
  if (typeof source?.remoteAddress === 'string' && Number.isInteger(source?.remotePort)) {
    return JSON.stringify([channelId, 'remote', source.remoteAddress, source.remotePort]);
  }
  return JSON.stringify([channelId, 'stream']);
}

function rememberResync(key, channelId, peerId = null) {
  if (!resyncSources.has(key) && resyncSources.size >= WF_MAX_STREAMS) resyncSources.delete(resyncSources.keys().next().value);
  resyncSources.set(key, { channelId, peerId });
}

function discardSource(chId, source) {
  const key = waveformSourceKey(chId, source);
  parsers.delete(key);
  rememberResync(key, chId, source?.peerId || null);
}

function getSourceParser(chId, source) {
  const key = waveformSourceKey(chId, source);
  let entry = parsers.get(key);
  if (entry) parsers.delete(key); // LRU：来自不同 UDP 来源的残片绝不拼接。
  else {
    if (parsers.size >= WF_MAX_STREAMS) parsers.delete(parsers.keys().next().value);
    const parser = protocol === 'justfloat' ? new JustFloatParser()
      : protocol === 'custom' ? new CustomFrameParser(customConfig) : new FireWaterParser();
    if (resyncSources.delete(key)) parser.discardPartial(true);
    entry = { channelId: chId, peerId: source?.peerId || null, parser };
  }
  parsers.set(key, entry);
  return entry.parser;
}

function resetAllParsers(requireBoundary = false) {
  if (requireBoundary) {
    for (const [key, entry] of parsers) rememberResync(key, entry.channelId, entry.peerId);
  } else resyncSources.clear();
  parsers.clear();
}

function resetChannelParser(chId, peerId = null) {
  for (const map of [parsers, resyncSources]) {
    for (const [key, entry] of map) {
      if (entry.channelId === chId && (peerId === null || entry.peerId === peerId)) map.delete(key);
    }
  }
}

function effectiveChannelId() { return listenChannelId || S.selectedChannelId || ''; }

function ensureListeningContext() {
  if (listenChannelId && !channelById(listenChannelId)) listenChannelId = '';
  const current = effectiveChannelId();
  if (observedListenChannelId !== current) {
    clearWaveform();
    toolbarDirty = true;
  }
}

function isWaveformVisible() {
  if (typeof document === 'undefined' || document.hidden) return false;
  const view = $('view-waveform');
  return !!(view && !view.hidden);
}

function fmtVal(v) {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs !== 0 && (abs >= 1e6 || abs < 1e-3)) return v.toExponential(2);
  return Number(v.toFixed(4)).toString();
}

function scheduleDraw() {
  dirty = true;
  if (!isWaveformVisible() || rafId || typeof requestAnimationFrame !== 'function') return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    if (!dirty || !isWaveformVisible()) return;
    dirty = false;
    if (toolbarDirty) {
      toolbarDirty = false;
      updateToolbarDom();
    }
    // 某些浏览器/测试环境不支持 Canvas 或可能丢失 context；不能让 RAF 抛出页面错误。
    try {
      drawCanvas();
      canvasError = '';
    } catch {
      canvasError = '波形画布暂不可用，请检查浏览器 Canvas 支持';
    }
    renderLegend();
  });
}

function renderToolbar() {
  ensureListeningContext();
  toolbarDirty = true;
  scheduleDraw();
}

function readThemePalette() {
  const st = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement)
    : null;
  const get = (k, fallback) => (st && st.getPropertyValue(k).trim()) || fallback;
  const dark = document.documentElement.getAttribute('data-theme') === 'dark'
    || (!document.documentElement.getAttribute('data-theme')
      && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches);
  return {
    bg: get('--panel', dark ? '#191c24' : '#ffffff'),
    grid: get('--line', dark ? '#272c3a' : '#e7eaf2'),
    axis: get('--line-2', dark ? '#363d50' : '#d4dae8'),
    text: get('--text', dark ? '#eceef5' : '#1c2333'),
    muted: get('--text-2', dark ? '#a0a9bd' : '#525c72'),
    tooltipBg: dark ? 'rgba(20, 22, 29, 0.92)' : 'rgba(255, 255, 255, 0.94)',
  };
}

function visibleSlice() {
  const count = ring.count;
  const win = Math.max(20, Math.min(WF_CAPACITY, Math.round(windowPoints)));
  const maxPan = Math.max(0, count - win);
  if (panOffset > maxPan) panOffset = maxPan;
  if (panOffset < 0) panOffset = 0;
  const end = Math.max(0, count - Math.round(panOffset));
  const start = Math.max(0, end - win);
  return { start, end, span: Math.max(1, win - 1) };
}

export function validateWaveformRange(minimum, maximum) {
  const yMin = configNumber(minimum);
  const yMax = configNumber(maximum);
  if (yMin === null || yMax === null) return { ok: false, error: 'Y 轴上下限须为非空的有限数值' };
  if (yMin >= yMax) return { ok: false, error: 'Y 轴上限须大于下限' };
  return { ok: true, error: null, yMin, yMax };
}

// 有限端点的跨度仍可能为 Infinity（如 ±1e308）；这些函数不把 Infinity/NaN 送入 Canvas。
export function waveformYRatio(value, yMin, yMax) {
  if (!Number.isFinite(value) || !Number.isFinite(yMin) || !Number.isFinite(yMax) || yMin >= yMax) return null;
  if (value <= yMin) return 0;
  if (value >= yMax) return 1;
  const span = yMax - yMin;
  return Number.isFinite(span) ? (value - yMin) / span
    : ((value / 2) - (yMin / 2)) / ((yMax / 2) - (yMin / 2));
}

export function interpolateWaveformRange(yMin, yMax, ratio) {
  if (ratio <= 0) return yMin;
  if (ratio >= 1) return yMax;
  const span = yMax - yMin;
  return Number.isFinite(span) ? yMin + span * ratio : yMin * (1 - ratio) + yMax * ratio;
}

export function paddedWaveformRange(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return { yMin: -1, yMax: 1 };
  const scale = Math.max(Math.abs(lo), Math.abs(hi), 1);
  const pad = lo === hi ? Math.max(1, Math.abs(lo) * 0.15) : ((hi / scale) - (lo / scale)) * 0.1 * scale;
  const lower = lo - pad;
  const upper = hi + pad;
  return { yMin: Number.isFinite(lower) ? lower : -Number.MAX_VALUE,
    yMax: Number.isFinite(upper) ? upper : Number.MAX_VALUE };
}

function computeYRange(start, end, activeChs) {
  if (!autoScale) return { yMin: yMinLock, yMax: yMaxLock };
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of activeChs) {
    if (!ring.visible[c]) continue;
    const arr = ring.series[c];
    for (let i = start; i < end; i++) {
      const v = arr[ring.ringIndex(i)];
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return paddedWaveformRange(lo, hi);
}

function drawCanvas() {
  const canvas = $('wf-canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');

  const dimension = (v, fallback, minimum) => Number.isFinite(v) && v > 0 ? Math.min(16384, Math.max(minimum, v)) : fallback;
  const w = dimension(canvas.clientWidth, 640, 240);
  const h = dimension(canvas.clientHeight, 360, 180);
  const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
  const requestedDpr = Number.isFinite(rawDpr) ? Math.min(3, Math.max(1, rawDpr)) : 1;
  // 分辨率/面积双上限，避免极大视口或 DPR 导致无界画布分配（最大约 64 MiB 像素）。
  const dpr = Math.min(requestedDpr, 8192 / w, 8192 / h, Math.sqrt(16777216 / (w * h)));
  const bw = Math.max(1, Math.floor(w * dpr));
  const bh = Math.max(1, Math.floor(h * dpr));
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const pal = readThemePalette();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const padL = 62;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);

  const activeChs = ring.activeChannels();
  const { start, end, span } = visibleSlice();
  const { yMin, yMax } = computeYRange(start, end, activeChs);

  // 网格线与刻度
  const yTicks = 6;
  const xTicks = 8;
  ctx.font = '11px "Cascadia Mono", Consolas, monospace';
  ctx.lineWidth = 1;

  for (let i = 0; i <= yTicks; i++) {
    const ratio = i / yTicks;
    const y = Math.round(padT + ratio * plotH) + 0.5;
    ctx.strokeStyle = i === 0 || i === yTicks ? pal.axis : pal.grid;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();

    const val = interpolateWaveformRange(yMin, yMax, 1 - ratio);
    ctx.fillStyle = pal.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(fmtVal(val), padL - 8, y);
  }

  for (let i = 0; i <= xTicks; i++) {
    const ratio = i / xTicks;
    const x = Math.round(padL + ratio * plotW) + 0.5;
    ctx.strokeStyle = i === 0 || i === xTicks ? pal.axis : pal.grid;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();

    const baseSeq = ring.totalSamples - ring.count + start;
    const sampleNo = Math.round(baseSeq + ratio * span);
    ctx.fillStyle = pal.muted;
    ctx.textAlign = i === xTicks ? 'right' : i === 0 ? 'left' : 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`#${Math.max(0, sampleNo)}`, x, padT + plotH + 7);
  }

  if (ring.count === 0 || !activeChs.length) {
    ctx.fillStyle = pal.muted;
    ctx.font = '13px system-ui, "Microsoft YaHei UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('等待实时波形数据…（支持 VOFA+ FireWater / JustFloat / 自定义 Hex 帧）', padL + plotW / 2, padT + plotH / 2);
    return;
  }

  // 裁剪到绘图区并渲染各通道曲线
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, padT, plotW, plotH);
  ctx.clip();

  const visibleCount = end - start;
  const xStep = plotW / span;

  for (const c of activeChs) {
    if (!ring.visible[c]) continue;
    const arr = ring.series[c];
    ctx.strokeStyle = WF_PALETTE[c % WF_PALETTE.length];
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let penDown = false;
    for (let k = 0; k < visibleCount; k++) {
      const v = arr[ring.ringIndex(start + k)];
      if (!Number.isFinite(v)) { penDown = false; continue; }
      const x = padL + k * xStep;
      const y = padT + (1 - waveformYRatio(v, yMin, yMax)) * plotH;
      if (!penDown) {
        ctx.moveTo(x, y);
        penDown = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }
  ctx.restore();

  // 十字准星与采样点读数浮窗
  if (crosshair
      && crosshair.x >= padL && crosshair.x <= padL + plotW
      && crosshair.y >= padT && crosshair.y <= padT + plotH
      && visibleCount > 0) {
    const k = Math.max(0, Math.min(visibleCount - 1, Math.round((crosshair.x - padL) / xStep)));
    const snapX = padL + k * xStep;
    const rIdx = ring.ringIndex(start + k);
    const seqNo = ring.totalSamples - ring.count + start + k;
    const tsUs = String(Math.round(ring.timestamps[rIdx]) * 1000);

    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = pal.muted;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(snapX, padT);
    ctx.lineTo(snapX, padT + plotH);
    ctx.moveTo(padL, crosshair.y);
    ctx.lineTo(padL + plotW, crosshair.y);
    ctx.stroke();
    ctx.restore();

    const rows = [`#${seqNo}  ${fmtTime(tsUs)}`];
    for (const c of activeChs) {
      if (!ring.visible[c]) continue;
      const v = ring.series[c][rIdx];
      if (!Number.isFinite(v)) continue;
      const py = padT + (1 - waveformYRatio(v, yMin, yMax)) * plotH;
      if (py >= padT && py <= padT + plotH) {
        ctx.fillStyle = WF_PALETTE[c % WF_PALETTE.length];
        ctx.beginPath();
        ctx.arc(snapX, py, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      rows.push({ color: WF_PALETTE[c % WF_PALETTE.length], text: `${ring.names[c]}: ${fmtVal(v)}` });
    }

    ctx.font = '11px "Cascadia Mono", Consolas, monospace';
    let boxW = ctx.measureText(rows[0]).width + 20;
    for (let i = 1; i < rows.length; i++) {
      boxW = Math.max(boxW, ctx.measureText(rows[i].text).width + 30);
    }
    const lineH = 16;
    const boxH = 12 + rows.length * lineH;
    let bx = snapX + 12;
    if (bx + boxW > padL + plotW) bx = snapX - boxW - 12;
    bx = Math.max(padL + 4, bx);
    let by = Math.max(padT + 4, Math.min(padT + plotH - boxH - 4, crosshair.y - boxH / 2));

    ctx.fillStyle = pal.tooltipBg;
    ctx.strokeStyle = pal.axis;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(bx, by, boxW, boxH, 8) : ctx.rect(bx, by, boxW, boxH);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = pal.muted;
    ctx.fillText(rows[0], bx + 9, by + 6 + lineH * 0.5);
    for (let i = 1; i < rows.length; i++) {
      const cy = by + 6 + lineH * (i + 0.5);
      ctx.fillStyle = rows[i].color;
      ctx.fillRect(bx + 9, cy - 4, 8, 8);
      ctx.fillStyle = pal.text;
      ctx.fillText(rows[i].text, bx + 22, cy);
    }
  }
}

const legendItems = new Map(); // chIdx -> { li, nameNode, curNode, statNode, toggle }

function renderLegend() {
  const active = ring.activeChannels();
  const empty = $('wf-legend-empty');
  if (empty) empty.hidden = active.length > 0;
  const statNode = $('wf-status');
  if (statNode) {
    const ch = channelById(effectiveChannelId());
    const chTxt = ch ? channelName(ch) : '未选择通道';
    const panTxt = panOffset > 0 ? ` · 历史回看 -${Math.round(panOffset)} 点` : '';
    const error = canvasError || (protocol === 'custom' ? customValidation.error : '') || (!autoScale ? rangeError : '');
    const text = `${chTxt} · ${active.length} 通道 · ${ring.count} / ${WF_CAPACITY} 点${paused ? ' · 已暂停采样' : ''}${panTxt}${error ? ` · ✕ ${error}` : ''}`;
    if (statNode.textContent !== text) statNode.textContent = text;
  }
  const list = $('wf-legend');
  if (!list) return;
  const mask = active.join(',');
  if (mask !== legendBuiltMask) {
    legendBuiltMask = mask;
    legendItems.clear();
    list.replaceChildren(...active.map((c) => {
      const dot = el('span', { class: 'wf-ch-dot', 'aria-hidden': 'true' });
      dot.style.backgroundColor = WF_PALETTE[c % WF_PALETTE.length];
      const nameNode = el('span', { class: 'wf-ch-name', text: ring.names[c] });
      const curNode = el('span', { class: 'wf-ch-val mono', text: fmtVal(ring.latest[c]) });
      const top = el('div', { class: 'wf-ch-top' }, dot, nameNode, curNode);
      const minmax = el('div', { class: 'wf-ch-stat mono', text: `Min ${fmtVal(ring.min[c])} · Max ${fmtVal(ring.max[c])}` });
      const btn = el('button', {
        type: 'button', class: `wf-ch-item${ring.visible[c] ? '' : ' muted'}`,
        'aria-pressed': String(ring.visible[c]),
        onclick: () => { ring.visible[c] = !ring.visible[c]; scheduleDraw(); },
      }, top, minmax);
      const li = el('li', {}, btn);
      legendItems.set(c, { li, btn, nameNode, curNode, minmax });
      return li;
    }));
  } else {
    for (const c of active) {
      const it = legendItems.get(c);
      if (!it) continue;
      const current = fmtVal(ring.latest[c]);
      const stat = `Min ${fmtVal(ring.min[c])} · Max ${fmtVal(ring.max[c])}`;
      if (it.nameNode.textContent !== ring.names[c]) it.nameNode.textContent = ring.names[c];
      if (it.curNode.textContent !== current) it.curNode.textContent = current;
      if (it.minmax.textContent !== stat) it.minmax.textContent = stat;
      it.btn.classList.toggle('muted', !ring.visible[c]);
      it.btn.setAttribute('aria-pressed', String(ring.visible[c]));
    }
  }
}

const customFieldNodes = new Map();
let customEditorDirty = true;

function markField(node, invalid) {
  if (!node) return;
  node.setAttribute('aria-invalid', String(invalid));
  node.classList.toggle('invalid', invalid);
}

export function waveformSendTargetLabel(target = captureSendTarget()) {
  const ch = channelById(target.channelId);
  if (!ch) return '发送至当前选中通道：未选择（监听设置不改变发送目标）';
  const peer = ch.type === 'tcpServer' ? ` · 对端 ${target.peerId || '未选择'}`
    : ch.type === 'udp' ? ` · ${ch.settings?.remoteAddress || '未设远端'}:${ch.settings?.remotePort || '—'}` : '';
  return `发送至当前选中通道：${channelName(ch)}${peer}（监听设置不改变发送目标）`;
}

function updateToolbarDom() {
  const chSel = $('wf-channel');
  if (chSel) {
    chSel.replaceChildren(option('', '跟随当前通道'), ...channels().map((c) => option(c.id, channelName(c))));
    chSel.value = listenChannelId;
  }
  if ($('wf-proto')) $('wf-proto').value = protocol;
  const locked = isLocked();
  if ($('wf-custom-bar')) $('wf-custom-bar').hidden = protocol !== 'custom';
  if ($('wf-autoscale')) $('wf-autoscale').checked = autoScale;
  if ($('wf-yrange')) $('wf-yrange').hidden = autoScale;
  if ($('wf-pause')) {
    $('wf-pause').setAttribute('aria-pressed', String(paused));
    $('wf-pause').textContent = paused ? '继续' : '暂停';
    $('wf-pause').title = '暂停只停止记录采样，仍消费数据保持分帧同步；跨暂停的残帧会丢弃';
  }
  if ($('wf-tx-data')) $('wf-tx-data').disabled = locked;
  if ($('wf-tx-enc')) $('wf-tx-enc').disabled = locked;
  if ($('wf-tx-send')) {
    $('wf-tx-send').disabled = locked;
    $('wf-tx-send').title = waveformSendTargetLabel();
  }
  if ($('wf-tx-target')) $('wf-tx-target').textContent = waveformSendTargetLabel();
  if (customEditorDirty) { customEditorDirty = false; renderCustomFieldsEditor(); }
  const cfError = $('wf-cf-error');
  if (cfError) {
    cfError.textContent = customValidation.error ? `✕ ${customValidation.error}，已停止自定义帧采样` : '';
    cfError.hidden = !customValidation.error;
  }
  for (const [id, path] of [['wf-cf-header', 'headerHex'], ['wf-cf-len', 'frameLength'], ['wf-cf-cs', 'checksum'], ['wf-cf-cs-skip', 'checksumSkip']]) {
    markField($(id), customValidation.field === path);
  }
  for (const [path, node] of customFieldNodes) markField(node, customValidation.field === path);
  const yError = $('wf-range-error');
  if (yError) {
    yError.textContent = rangeError ? `✕ ${rangeError}，继续使用上次有效范围 ${fmtVal(yMinLock)}–${fmtVal(yMaxLock)}` : '';
    yError.hidden = !rangeError || autoScale;
  }
  markField($('wf-ymin'), !!rangeError);
  markField($('wf-ymax'), !!rangeError);
  renderQuickSlots();
}

function renderQuickSlots() {
  const wrap = $('wf-quick-slots');
  if (!wrap) return;
  const slots = getActiveMultiSendQuickSlots();
  const locked = isLocked();
  if (!slots.length) {
    wrap.replaceChildren(el('span', { class: 'hint', text: '在“终端 → 多条发送”填写指令后，可在此一键下发调参' }));
    return;
  }
  wrap.replaceChildren(...slots.map((s) => el('button', {
    type: 'button', class: 'small btn-plain wf-qbtn', disabled: locked,
    title: `${waveformSendTargetLabel()}\n${s.data}`,
    onclick: async () => {
      const note = $('wf-tx-note');
      const label = waveformSendTargetLabel();
      const epoch = S.projectEpoch;
      const instanceId = S.instanceId;
      const result = await sendMultiSlot(s.slot, s.page);
      if (note && epoch === S.projectEpoch && instanceId === S.instanceId) note.textContent = `${result.ok ? '✓ 已提交快捷指令' : `✕ ${result.reason || '发送失败'}`} · ${label}`;
    },
  }, s.name.trim() ? `${s.slot}·${s.name.trim()}` : `指令 ${s.slot}`)));
}

function renderCustomFieldsEditor() {
  const box = $('wf-cf-fields');
  if (!box) return;
  customFieldNodes.clear();
  const rows = customConfig.fields.map((f, idx) => {
    const nameIn = el('input', {
      type: 'text', class: 'wf-cf-name', value: f.name, maxlength: '32', placeholder: `CH${idx}`,
      'aria-label': `字段 ${idx + 1} 名称`, 'aria-describedby': 'wf-cf-error',
      oninput: () => { f.name = nameIn.value; applyCustomConfig(); },
    });
    const offIn = el('input', {
      type: 'number', class: 'short-number mono', value: String(f.offset), min: '0', max: '255', step: '1',
      'aria-label': `字段 ${idx + 1} 偏移`, 'aria-describedby': 'wf-cf-error',
      oninput: () => { f.offset = offIn.value; applyCustomConfig(); },
    });
    const typeSel = el('select', {
      class: 'compact-sel', 'aria-label': `字段 ${idx + 1} 类型`, 'aria-describedby': 'wf-cf-error',
      onchange: () => { f.type = typeSel.value; applyCustomConfig(); },
    }, ...Object.entries(CUSTOM_FIELD_TYPES).map(([k, spec]) => option(k, spec.label, k === f.type)));
    const scaleIn = el('input', {
      type: 'number', class: 'short-number mono', value: String(f.scale), step: 'any',
      'aria-label': `字段 ${idx + 1} 缩放系数`, 'aria-describedby': 'wf-cf-error',
      oninput: () => { f.scale = scaleIn.value; applyCustomConfig(); },
    });
    for (const [key, node] of [['name', nameIn], ['offset', offIn], ['type', typeSel], ['scale', scaleIn]]) {
      customFieldNodes.set(`fields.${idx}.${key}`, node);
    }
    const delBtn = el('button', {
      type: 'button', class: 'small btn-plain', 'aria-label': `移除字段 ${idx + 1}`,
      disabled: customConfig.fields.length <= 1,
      onclick: () => {
        if (customConfig.fields.length <= 1) return;
        customConfig.fields.splice(idx, 1);
        applyCustomConfig(true);
      },
    }, '×');
    return el('div', { class: 'wf-cf-row' },
      el('span', { class: 'hint mono', text: `#${idx}` }), nameIn,
      el('label', { class: 'fld-inline' }, '偏移', offIn), typeSel,
      el('label', { class: 'fld-inline' }, '缩放', scaleIn), delBtn);
  });
  box.replaceChildren(...rows);
}

function applyCustomConfig(rebuildEditor = false) {
  if ($('wf-cf-header')) customConfig.headerHex = $('wf-cf-header').value;
  if ($('wf-cf-len')) customConfig.frameLength = $('wf-cf-len').value;
  if ($('wf-cf-cs')) customConfig.checksum = $('wf-cf-cs').value;
  if ($('wf-cf-cs-skip')) customConfig.checksumSkip = $('wf-cf-cs-skip').value;
  customValidation = validateCustomFrameConfig(customConfig);
  const signature = JSON.stringify(customConfig);
  if (signature !== customSignature) {
    customSignature = signature;
    if (protocol === 'custom') clearWaveform(); // 不把不同偏移/缩放配置的数据混在同一历史中。
  }
  if (rebuildEditor) customEditorDirty = true;
  renderToolbar();
  return customValidation;
}

export function ingestWaveformBytes(channelId, bytes, timestampMs = Date.now(), source = null) {
  ensureListeningContext();
  if (typeof channelId !== 'string' || !channelId || channelId !== effectiveChannelId()) return 0;
  if (source?.truncated) { discardSource(channelId, source); return 0; }
  if (!(bytes instanceof Uint8Array) || !bytes.length) return 0;
  const ch = channelById(channelId);
  if (ch?.type === 'tcpServer' && (typeof source?.peerId !== 'string' || !source.peerId)) return 0;
  if (ch?.type === 'udp' && (typeof source?.remoteAddress !== 'string' || !source.remoteAddress || !Number.isInteger(source?.remotePort) || source.remotePort < 0 || source.remotePort > 65535)) return 0;
  const rt = runtime(channelId);
  if (rt && rt.state !== 'running') { resetChannelParser(channelId); return 0; }
  if (protocol === 'custom' && !customValidation.ok) return 0;
  const frames = getSourceParser(channelId, source).feed(bytes);
  // 暂停仍消费整条流：不丢字节、不拼接暂停前后的残片，仅丢弃此期间的采样输出。
  if (paused || !frames.length) return 0;
  for (const fr of frames) ring.push(fr.values, fr.names, timestampMs);
  scheduleDraw();
  return frames.length;
}

export function getWaveformSnapshot() {
  ensureListeningContext();
  const active = ring.activeChannels();
  return {
    protocol, paused, windowPoints, panOffset, autoScale,
    listenChannelId, effectiveChannelId: effectiveChannelId(), streamCount: parsers.size, resyncCount: resyncSources.size,
    customError: customValidation.error, rangeError, canvasError, yMinLock, yMaxLock,
    sampleCount: ring.count, totalSamples: ring.totalSamples, channelCount: active.length,
    channels: active.map((c) => ({
      index: c, name: ring.names[c], visible: ring.visible[c],
      latest: ring.latest[c], min: ring.min[c], max: ring.max[c],
    })),
    csv: ring.toCsv(),
  };
}

export function setWaveformProtocol(nextProto, customCfg = null) {
  if (!['firewater', 'justfloat', 'custom'].includes(nextProto)) { toast('未知的波形协议'); return false; }
  if (customCfg !== null) {
    const checked = validateCustomFrameConfig(customCfg);
    if (!checked.ok) {
      customValidation = checked;
      if (protocol === 'custom') clearWaveform();
      renderToolbar();
      toast(checked.error);
      return false;
    }
    customConfig = checked.config;
    customValidation = checked;
    customSignature = JSON.stringify(customConfig);
    for (const [id, key] of [['wf-cf-header', 'headerHex'], ['wf-cf-len', 'frameLength'], ['wf-cf-cs', 'checksum'], ['wf-cf-cs-skip', 'checksumSkip']]) {
      if ($(id)) $(id).value = String(customConfig[key]);
    }
  } else customValidation = validateCustomFrameConfig(customConfig);
  protocol = nextProto;
  clearWaveform();
  customEditorDirty = true;
  renderToolbar();
  return true;
}

export function setWaveformListenChannel(channelId = '') {
  if (typeof channelId !== 'string' || (channelId && !channelById(channelId))) { toast('监听通道不存在'); return false; }
  if (listenChannelId !== channelId) { listenChannelId = channelId; clearWaveform(); }
  renderToolbar();
  return true;
}

export function setWaveformPaused(next) {
  if (typeof next !== 'boolean') return false;
  if (paused !== next) {
    for (const entry of parsers.values()) entry.parser.discardPartial();
    paused = next;
  }
  renderToolbar();
  return true;
}

export function clearWaveform() {
  ring.clear();
  panOffset = 0;
  crosshair = null;
  legendBuiltMask = null;
  observedListenChannelId = effectiveChannelId();
  resetAllParsers();
  scheduleDraw();
}

export function exportWaveformCsv() {
  const csv = ring.toCsv();
  if (!csv) {
    toast('当前没有可导出的波形数据');
    return '';
  }
  const ok = downloadTextFile('linkscope-waveform.csv', csv);
  if (ok) toast(`已导出 ${ring.count} 点波形 CSV`);
  return csv;
}

async function sendQuickTune() {
  const enc = $('wf-tx-enc')?.value === 'text' ? 'text' : 'hex';
  const raw = $('wf-tx-data')?.value || '';
  const fOpts = currentFrameOptions();
  const built = buildFramePayload(raw, {
    encoding: enc,
    newline: fOpts.newline,
    checksum: fOpts.checksum,
    checksumSkip: fOpts.checksumSkip,
  });
  const note = $('wf-tx-note');
  if (built.error) {
    if (note) note.textContent = `✕ ${built.error}`;
    return;
  }
  if (!built.bytes.length) {
    if (note) note.textContent = '数据为空';
    return;
  }
  const target = captureSendTarget(); // 始终当前选中发送通道 + 该通道选中 TCP peer，与固定监听无关。
  const label = waveformSendTargetLabel(target);
  const epoch = S.projectEpoch;
  const instanceId = S.instanceId;
  const r = await dispatchRawSend(target.channelId, built.bytes, { peerId: target.peerId, wait: true });
  if (note && epoch === S.projectEpoch && instanceId === S.instanceId) note.textContent = `${r.ok ? `✓ 本地已写 ${built.bytes.length} B` : `✕ ${r.reason || '发送失败'}`} · ${label}`;
}

export function initWaveform() {
  if (initialized) return;
  initialized = true;
  for (const [id, value] of [['wf-cf-header', customConfig.headerHex], ['wf-cf-len', customConfig.frameLength], ['wf-cf-cs-skip', customConfig.checksumSkip], ['wf-ymin', yMinLock], ['wf-ymax', yMaxLock]]) {
    if ($(id) && !$(id).value) $(id).value = String(value);
  }
  $('wf-channel')?.addEventListener('change', (e) => setWaveformListenChannel(e.target.value));
  $('wf-proto')?.addEventListener('change', (e) => setWaveformProtocol(e.target.value));
  $('wf-window')?.addEventListener('change', (e) => {
    const v = configNumber(e.target.value);
    if (!Number.isInteger(v) || v < 20 || v > WF_CAPACITY) {
      markField(e.target, true);
      toast('波形窗口点数须为 20–5000 的整数');
      return;
    }
    markField(e.target, false);
    windowPoints = v;
    scheduleDraw();
  });
  const applyRange = () => {
    const checked = validateWaveformRange($('wf-ymin')?.value ?? yMinLock, $('wf-ymax')?.value ?? yMaxLock);
    rangeError = checked.error || '';
    if (checked.ok) { yMinLock = checked.yMin; yMaxLock = checked.yMax; }
    renderToolbar();
  };
  $('wf-autoscale')?.addEventListener('change', (e) => {
    autoScale = !!e.target.checked;
    if (!autoScale) applyRange();
    renderToolbar();
  });
  $('wf-ymin')?.addEventListener('input', applyRange);
  $('wf-ymax')?.addEventListener('input', applyRange);
  $('wf-pause')?.addEventListener('click', () => setWaveformPaused(!paused));
  $('wf-clear')?.addEventListener('click', () => { clearWaveform(); toast('已清空波形'); });
  $('wf-export')?.addEventListener('click', exportWaveformCsv);

  for (const id of ['wf-cf-header', 'wf-cf-len', 'wf-cf-cs', 'wf-cf-cs-skip']) {
    $(id)?.addEventListener('input', () => applyCustomConfig());
    $(id)?.addEventListener('change', () => applyCustomConfig());
  }
  $('wf-cf-add')?.addEventListener('click', () => {
    if (customConfig.fields.length >= 8) { toast('自定义帧最多提取 8 个字段'); return; }
    if (!customValidation.ok) { toast('请先修正自定义帧配置后再添加字段'); return; }
    const fields = customValidation.config.fields;
    const last = fields[fields.length - 1];
    const nextOff = last.offset + CUSTOM_FIELD_TYPES[last.type].size;
    if (nextOff >= customValidation.config.frameLength) { toast('新字段超出整帧长度，请先增大整帧长度'); return; }
    customConfig.fields.push({ name: `F${fields.length}`, offset: nextOff, type: 'uint8', scale: 1 });
    applyCustomConfig(true);
  });

  $('wf-tx-send')?.addEventListener('click', sendQuickTune);
  $('wf-tx-data')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); return sendQuickTune(); }
  });

  // Canvas 交互：滚轮缩放、按住拖拽平移、悬停十字准星、双击回实时末尾
  const canvas = $('wf-canvas');
  if (canvas) {
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.25 : 0.8;
      windowPoints = Math.max(20, Math.min(WF_CAPACITY, Math.round(windowPoints * factor)));
      const sel = $('wf-window');
      if (sel && [...sel.options].some((o) => Number(o.value) === windowPoints)) sel.value = String(windowPoints);
      scheduleDraw();
    }, { passive: false });

    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      dragging = { startX: e.clientX, startPan: panOffset };
      canvas.classList.add('dragging');
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = null;
      canvas.classList.remove('dragging');
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('mouseup', endDrag);
      window.addEventListener('resize', scheduleDraw);
    }
    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      crosshair = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      if (dragging) {
        const dx = e.clientX - dragging.startX;
        const plotW = Math.max(80, rect.width - 78);
        const deltaSamples = (dx / plotW) * windowPoints;
        const maxPan = Math.max(0, ring.count - windowPoints);
        panOffset = Math.max(0, Math.min(maxPan, dragging.startPan + deltaSamples));
      }
      scheduleDraw();
    });
    canvas.addEventListener('mouseleave', () => {
      crosshair = null;
      scheduleDraw();
    });
    canvas.addEventListener('dblclick', () => {
      panOffset = 0;
      scheduleDraw();
    });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => scheduleDraw()).observe(canvas);
    }
  }

  on('data', (ev) => {
    if (!ev || ev.direction !== 'rx' || typeof ev.data !== 'string' || ev.channelId !== effectiveChannelId()) return;
    let bytes;
    try { bytes = b64ToBytes(ev.data); }
    catch { discardSource(ev.channelId, ev); return; }
    let tsMs = Date.now();
    if (typeof ev.timestampUs === 'string' && /^\d{1,20}$/.test(ev.timestampUs)) {
      const value = Number(BigInt(ev.timestampUs) / 1000n);
      if (value <= 8640000000000000) tsMs = value;
    }
    ingestWaveformBytes(ev.channelId, bytes, tsMs, ev);
  });
  on('gap', () => resetAllParsers(true));
  on('peer', (ev) => {
    if (ev?.type === 'peer.disconnected') resetChannelParser(ev.channelId, ev.peerId);
    renderToolbar();
  });
  on('runtime', (chId) => {
    const rt = runtime(chId);
    if (!rt || rt.state !== 'running') resetChannelParser(chId);
    else if (channelById(chId)?.type === 'tcpServer') {
      for (const map of [parsers, resyncSources]) {
        for (const entry of map.values()) {
          if (entry.channelId === chId && entry.peerId && !rt.peers?.some((p) => p.peerId === entry.peerId)) resetChannelParser(chId, entry.peerId);
        }
      }
    }
    renderToolbar();
  });
  on('selection', renderToolbar); // 跟随监听时清空历史；固定监听只更新发送目的地标签。
  on('project', (ev) => {
    if (ev?.cause === 'load' || observedInstanceId !== S.instanceId || observedProjectEpoch !== S.projectEpoch) {
      clearWaveform(); // projectGeneration 的同文件重载也会改变 epoch，不能把 gap 前的历史留到新工程。
      if ($('wf-tx-note')) $('wf-tx-note').textContent = '';
    } else if (ev?.cause === 'snapshot') resetAllParsers(true);
    observedInstanceId = S.instanceId;
    observedProjectEpoch = S.projectEpoch;
    for (const map of [parsers, resyncSources]) {
      for (const entry of map.values()) {
        const ch = channelById(entry.channelId);
        const rt = runtime(entry.channelId);
        if (!ch || rt?.state !== 'running') resetChannelParser(entry.channelId);
        else if (ch.type === 'tcpServer' && entry.peerId && !rt.peers?.some((p) => p.peerId === entry.peerId)) resetChannelParser(entry.channelId, entry.peerId);
      }
    }
    renderToolbar();
  });
  on('multiSendSlots', renderToolbar);
  on('viewChanged', (v) => { if (v === 'waveform') renderToolbar(); });
  on('themeChanged', scheduleDraw);
  on('sync', (next) => { if (next !== 'ready') resetAllParsers(true); renderToolbar(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && isWaveformVisible()) scheduleDraw(); });

  renderToolbar();
}

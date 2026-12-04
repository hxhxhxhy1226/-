// checksum.js: 发送帧尾自动校验计算与全编码帧尾换行组装（纯函数，零副作用）.
// 支持 Sum8 累加和、XOR8 异或、CRC16-Modbus (小端)、CRC16-CCITT (大端) 及帧头跳过偏移，
// 并严格执行「仅当输入解码出非空有效字节时才追加校验码与换行符」规则。
import { parseHex, parseBase64, utf8 } from './util.js';

export const NEWLINE_BYTES = {
  '': new Uint8Array(0),
  crlf: Uint8Array.of(0x0d, 0x0a),
  lf: Uint8Array.of(0x0a),
  cr: Uint8Array.of(0x0d),
};

export const CHECKSUM_LABEL = {
  '': '无附加校验',
  sum8: 'Sum8 累加和',
  xor8: 'XOR8 异或',
  crc16_modbus: 'CRC16-Modbus',
  crc16_ccitt: 'CRC16-CCITT',
};

export function crc16Modbus(bytes, start = 0, end = bytes.length) {
  let crc = 0xffff;
  for (let i = start; i < end; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
    }
  }
  return crc & 0xffff;
}

export function crc16Ccitt(bytes, start = 0, end = bytes.length) {
  let crc = 0xffff;
  for (let i = start; i < end; i++) {
    crc ^= (bytes[i] << 8);
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xffff) : ((crc << 1) & 0xffff);
    }
  }
  return crc & 0xffff;
}

export function computeChecksum(bytes, mode, skipBytes = 0) {
  if (!mode || !bytes || bytes.length === 0) {
    return { suffix: new Uint8Array(0), error: null };
  }
  const skip = Math.max(0, Math.floor(Number(skipBytes) || 0));
  if (bytes.length <= skip) {
    return {
      suffix: new Uint8Array(0),
      error: `参与校验的数据不足（当前 ${bytes.length} 字节，需多于跳过的 ${skip} 字节帧头）`,
    };
  }
  switch (mode) {
    case 'sum8': {
      let sum = 0;
      for (let i = skip; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
      return { suffix: Uint8Array.of(sum), error: null };
    }
    case 'xor8': {
      let x = 0;
      for (let i = skip; i < bytes.length; i++) x ^= bytes[i];
      return { suffix: Uint8Array.of(x & 0xff), error: null };
    }
    case 'crc16_modbus': {
      const crc = crc16Modbus(bytes, skip, bytes.length);
      return { suffix: Uint8Array.of(crc & 0xff, (crc >>> 8) & 0xff), error: null };
    }
    case 'crc16_ccitt': {
      const crc = crc16Ccitt(bytes, skip, bytes.length);
      return { suffix: Uint8Array.of((crc >>> 8) & 0xff, crc & 0xff), error: null };
    }
    default:
      return { suffix: new Uint8Array(0), error: `未知的校验算法：${mode}` };
  }
}

export function decodeRawInput(rawText, encoding = 'hex') {
  const text = String(rawText ?? '');
  if (encoding === 'hex') return parseHex(text);
  if (encoding === 'base64') return parseBase64(text.trim());
  return { bytes: utf8(text) };
}

export function buildFramePayload(rawText, {
  encoding = 'hex',
  newline = '',
  checksum = '',
  checksumSkip = 0,
} = {}) {
  const empty = new Uint8Array(0);
  const decoded = decodeRawInput(rawText, encoding);
  if (decoded.error) {
    return { bytes: empty, rawCount: 0, checksumBytes: empty, newlineBytes: empty, error: decoded.error };
  }
  const base = decoded.bytes;
  // 严格执行「仅当输入框非空时追加校验与换行」：空输入保持 0 字节禁发状态
  if (base.length === 0) {
    return { bytes: empty, rawCount: 0, checksumBytes: empty, newlineBytes: empty, error: null };
  }
  const cs = computeChecksum(base, checksum, checksumSkip);
  if (cs.error) {
    return { bytes: empty, rawCount: base.length, checksumBytes: empty, newlineBytes: empty, error: cs.error };
  }
  const csBytes = cs.suffix;
  const nlBytes = NEWLINE_BYTES[newline] || empty;
  if (csBytes.length === 0 && nlBytes.length === 0) {
    return { bytes: base, rawCount: base.length, checksumBytes: empty, newlineBytes: empty, error: null };
  }
  const out = new Uint8Array(base.length + csBytes.length + nlBytes.length);
  out.set(base, 0);
  if (csBytes.length) out.set(csBytes, base.length);
  if (nlBytes.length) out.set(nlBytes, base.length + csBytes.length);
  return { bytes: out, rawCount: base.length, checksumBytes: csBytes, newlineBytes: nlBytes, error: null };
}

// presets.js: 发送预设 (docs/API.md §11). A preset only fills the send bar; nothing is
// sent from here. Data is checked locally with the send-bar rules (Hex, UTF-8 text,
// Base64, at most 1 MiB decoded) before the whole list is written with
// PUT /projects/settings; the list is redrawn from the project.updated event.
import { $, el, option, parseHex, parseBase64, utf8, toHex, jsonBytes, newId, replaceKeepFocus } from './util.js';
import { S, on, emit, channels, channelById } from './state.js';
import { channelName } from './labels.js';
import { commitSettings } from './ops.js';
import { confirmDialog } from './dialogs.js';
import { fillSendbar } from './sendbar.js';

const ENC_TEXT = { hex: 'Hex', text: '文本 UTF-8', base64: 'Base64' };
const MIB = 1048576;
const list = () => (S.project && Array.isArray(S.project.presets) ? S.project.presets : []);
const short = (s, n = 48) => (s.length > n ? `${s.slice(0, n)}…` : s);

function decode(enc, data) {
  if (enc === 'hex') return parseHex(data);
  if (enc === 'base64') return parseBase64(data.trim());
  return { bytes: utf8(data) };
}

function renderForm() {
  const sel = $('pr-channel');
  const keep = sel.value;
  sel.replaceChildren(option('', '不绑定通道'), ...channels().map((c) => option(c.id, channelName(c))));
  sel.value = channelById(keep) ? keep : '';
}

function render() {
  const ps = list();
  replaceKeepFocus($('pr-list'), ps.map((p) => {
    const ch = p.channelId ? channelById(p.channelId) : null;
    const d = decode(p.encoding, p.data || '');
    const size = d.error ? '数据无法解码' : `${d.bytes.length} 字节`;
    return el('li', { class: 'item' },
      el('span', { class: 'txt' },
        el('span', { class: 'nm', text: p.name || p.id }),
        el('span', { class: 'sub', text: `${ENC_TEXT[p.encoding] || p.encoding} · ${size} · ${ch ? channelName(ch) : '不绑定通道'}` }),
        el('span', { class: 'sub mono', text: short(p.data || '') })),
      el('span', { class: 'actions' },
        el('button', { type: 'button', dataset: { key: `${p.id}:fill` }, onclick: () => use(p) }, '填入发送栏'),
        el('button', { type: 'button', dataset: { key: `${p.id}:del` }, 'aria-label': `删除预设 ${p.name || p.id}`, onclick: () => remove(p) }, '删除')));
  }), $('pr-name'));
  $('pr-empty').hidden = ps.length > 0;
}

// Show the terminal view first so the send bar can take focus; nothing is sent.
function use(p) {
  emit('view', 'terminal');
  fillSendbar(p);
}

async function remove(p) {
  const ok = await confirmDialog({
    title: '删除预设', message: '预设将从当前工程中移除；保存工程后才写入文件。', confirmText: '删除',
    rows: [['预设', p.name || p.id], ['编码', ENC_TEXT[p.encoding] || p.encoding], ['数据', short(p.data || '', 64)]],
  });
  if (ok) commitSettings({ presets: list().filter((x) => x.id !== p.id) }, $('pr-note'), `已删除预设“${p.name || p.id}”`);
}

function preview() {
  const d = decode($('pr-enc').value, $('pr-data').value);
  const out = $('pr-preview');
  out.classList.toggle('bad', !!d.error);
  out.textContent = d.error ? `✕ ${d.error}` : `解码后 ${d.bytes.length} 字节${d.bytes.length ? `：${toHex(d.bytes, 32)}${d.bytes.length > 32 ? ' …' : ''}` : ''}`;
}

function clearFail() {
  $('pr-error').hidden = true;
  for (const c of $('form-preset').querySelectorAll('[aria-invalid]')) c.removeAttribute('aria-invalid');
}

function fail(id, text) {
  $('pr-error').textContent = `✕ ${text}`;
  $('pr-error').hidden = false;
  $(id).setAttribute('aria-invalid', 'true');
  $(id).focus();
}

async function add(e) {
  e.preventDefault(); // never a native form submission
  clearFail();
  const encoding = $('pr-enc').value;
  const raw = $('pr-data').value;
  const d = decode(encoding, raw);
  if (d.error) { fail('pr-data', `${d.error}，预设未添加`); return; }
  const max = S.limits.maxSendBytes || MIB;
  if (d.bytes.length > max) { fail('pr-data', `解码后 ${d.bytes.length} 字节，超过上限 ${max} 字节`); return; }
  const ps = list();
  const data = encoding === 'hex' ? toHex(d.bytes) : encoding === 'base64' ? raw.trim() : raw;
  const p = { id: newId('pre', ps), name: $('pr-name').value.trim() || `预设 ${ps.length + 1}`, encoding, data };
  const ch = channelById($('pr-channel').value);
  if (ch) p.channelId = ch.id;
  const patch = { presets: [...ps, p] };
  if (jsonBytes({ expectedRevision: S.projectRevision, ...patch }) > (S.limits.maxJsonBodyBytes || MIB)) {
    fail('pr-data', '全部预设编码后超过单次请求上限 1 MiB，请先删减预设');
    return;
  }
  if (await commitSettings(patch, $('pr-note'), `已添加预设“${p.name}”`)) {
    $('pr-name').value = '';
    $('pr-data').value = '';
    preview();
  }
}

export function initPresets() {
  $('form-preset').addEventListener('submit', add);
  $('pr-enc').addEventListener('change', () => { clearFail(); preview(); });
  $('pr-data').addEventListener('input', () => { clearFail(); preview(); });
  on('project', () => { renderForm(); render(); });
  renderForm();
  render();
  preview();
}

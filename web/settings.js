// settings.js: 设置 (docs/API.md §2, §3, §11). Project name; open/save through the
// backend's native file dialogs (the page never sends a path); file and dirty state;
// session expiry; about. 202 shows 已排队 and results appear only at a terminal state.
import { $, big, fmtDateTime, onFrame } from './util.js';
import { api, errorText } from './api.js';
import { S, on, channels, runtime, isTerminal, sendLock } from './state.js';
import { UNSUPPORTED_CAPS } from './labels.js';
import { track, commitSettings, putSettings, postProject } from './ops.js';
import { confirmDialog } from './dialogs.js';
import { flushMultiSendSync } from './multisend.js';

const PROJECT_OPS = new Set(['projectLoad', 'projectSave']);
const BEHIND = '（对话框可能在浏览器窗口后面）';
let skewUs = 0n;     // server clock minus local clock, from the last snapshot
let waiting = false; // a load/save started here is not terminal yet
let shownName = '';  // last project name written into the input

const nowUs = () => BigInt(Date.now()) * 1000n;
const projectName = () => (S.project && S.project.projectName) || '未命名工程';
const fileText = (f) => (f ? f.path || f.name : '尚未保存为工程文件');

function fileReason() {
  const lock = sendLock();
  if (lock) return lock;
  if (waiting || [...S.operations.values()].some((o) => PROJECT_OPS.has(o.kind) && !isTerminal(o))) return '工程读写进行中：请先在系统对话框中完成或取消';
  return null;
}

function loadReason() {
  if (channels().some((c) => ((runtime(c.id) || {}).state || 'stopped') !== 'stopped')) return '请先关闭全部通道';
  if ([...S.operations.values()].some((o) => o.channelId && !isTerminal(o))) return '通道操作进行中';
  return null;
}

const render = onFrame(() => {
  const input = $('set-name');
  const cur = (S.project && S.project.projectName) || '';
  if (input.value === shownName) { input.value = cur; shownName = cur; } // keep what the user is typing
  $('set-file').textContent = fileText(S.projectFile);
  $('set-dirty-icon').textContent = S.dirty ? '●' : S.projectFile ? '✓' : '○';
  $('set-dirty-text').textContent = S.dirty ? '有未保存的更改' : S.projectFile ? '已保存' : '无未保存的更改';
  const sideName = $('side-proj-name');
  if (sideName) sideName.textContent = projectName();
  const sideMeta = $('side-proj-meta');
  if (sideMeta) {
    const fileLabel = S.projectFile ? (S.projectFile.name || S.projectFile.path) : '尚未保存为工程文件';
    const syncLabel = S.dirty ? '有未保存的更改' : S.projectFile ? '配置与预设已保存' : '本地暂存中';
    sideMeta.textContent = `${syncLabel} · ${fileLabel}`;
  }
  document.title = `${S.dirty ? '● ' : ''}${projectName()} · LinkScope`;
  const fr = fileReason();
  const lr = fr || loadReason();
  // The reason line describes only the buttons it actually disables.
  for (const [id, r] of [['set-open', lr], ['set-save', fr], ['set-saveas', fr]]) {
    const b = $(id);
    b.setAttribute('aria-disabled', String(!!r));
    if (r) b.setAttribute('aria-describedby', 'set-file-reason'); else b.removeAttribute('aria-describedby');
  }
  $('set-file-reason').hidden = !lr;
  $('set-file-reason').textContent = fr ? `⊘ ${fr}` : lr ? `⊘ 打开其他工程前：${lr}` : '';
});

function renderSession() {
  const box = $('set-session');
  if (S.sync === 'expired' || S.sync === 'nosession') { box.textContent = '会话已过期，请从通知区域重新打开'; return; }
  if (S.sync === 'shutdown') { box.textContent = '服务已退出'; return; }
  if (!S.sessionExpiresAtUs) { box.textContent = '—'; return; }
  const exp = big(S.sessionExpiresAtUs);
  const left = exp - (nowUs() + skewUs);
  const min = left > 0n ? Number(left / 60000000n) : 0;
  box.textContent = `到期时间 ${fmtDateTime(exp - skewUs)}（约 ${Math.floor(min / 60)} 小时 ${min % 60} 分钟后）。到期后须从通知区域图标重新打开。`;
}

function renderAbout() {
  const s = S.server || {};
  $('set-about-name').textContent = s.name || '—';
  $('set-about-version').textContent = s.version || '—';
  $('set-about-instance').textContent = S.instanceId || '—';
  const off = UNSUPPORTED_CAPS.filter(([k]) => S.capabilities[k] === false).map(([, t]) => t);
  $('set-caps').textContent = off.length ? off.join('、') : '无';
}

function outcome(verb, op) {
  if (!op) return `${verb}结果未知：请先查看上方的文件状态（未自动重试）`;
  if (op.state === 'succeeded') return `✓ 已${verb}：${fileText((op.result && op.result.projectFile) || S.projectFile)}`;
  if (op.state === 'cancelled') return `已取消${verb}`;
  const e = op.error || {};
  return `✕ ${verb}失败：${e.message || e.code || '未知错误'}${e.field ? `（字段 ${e.field}）` : ''}`;
}

function finish(text) {
  waiting = false;
  $('set-file-note').textContent = text;
  render();
}

// POST load/save; the backend shows the native dialog. Never retried automatically.
async function fileOp(path, body, verb, hint) {
  const note = $('set-file-note');
  note.textContent = `正在提交${verb}…`;
  try {
    const { status, data } = await postProject(path, body);
    if (status === 202) note.textContent = `已排队：${hint}`;
    track(data.operation, (op) => finish(outcome(verb, op)));
  } catch (e) { finish(`✕ 未${verb}：${errorText(e)}`); }
}

async function load() {
  if (fileReason() || loadReason()) return;
  // A draft inside the debounce window is part of the current project too.
  if (!await flushMultiSendSync(false)) { $('set-file-note').textContent = '✕ 未打开：多条发送草稿尚未同步，请先处理同步提示'; return; }
  if (fileReason() || loadReason()) return;
  if (S.dirty) {
    const ok = await confirmDialog({
      title: '打开其他工程', message: '当前工程有未保存的更改。打开其他工程会替换整个当前工程，这些更改将丢失。', confirmText: '仍然打开',
      rows: [['当前工程', projectName()], ['文件', fileText(S.projectFile)]],
    });
    if (!ok || fileReason() || loadReason()) return;
  }
  waiting = true;
  render();
  await fileOp('/projects/load', { expectedRevision: S.projectRevision }, '打开', `请在系统“打开”对话框中选择工程文件${BEHIND}`);
}

// The selected channel (uiState) is written only right before saving (API.md §11).
async function save(saveAs) {
  if (fileReason()) return;
  waiting = true;
  render();
  const verb = saveAs ? '另存为' : '保存';
  const synced = await flushMultiSendSync(false);
  if (!synced || sendLock()) { finish(`✕ 未${verb}：多条发送配置未同步或服务尚未就绪`); return; }
  let rev = S.projectRevision;
  const want = S.selectedChannelId || null;
  const have = (S.project && S.project.uiState && S.project.uiState.selectedChannelId) || null;
  if (want !== have) {
    try { rev = await putSettings({ uiState: { selectedChannelId: want } }); } catch (e) { finish(`✕ 未${verb}：${errorText(e)}`); return; }
  }
  const hint = saveAs || !S.projectFile ? `请在系统“保存”对话框中选择位置${BEHIND}` : '正在写入文件';
  await fileOp('/projects/save', { expectedRevision: rev, saveAs }, verb, hint);
}

async function rename(e) {
  e.preventDefault(); // never a native form submission
  const v = $('set-name').value.trim();
  if (await commitSettings({ projectName: v }, $('set-name-note'), '已修改工程名')) { $('set-name').value = v; shownName = v; }
}

export function initSettings() {
  $('form-name').addEventListener('submit', rename);
  $('set-open').addEventListener('click', load);
  $('set-save').addEventListener('click', () => save(false));
  $('set-saveas').addEventListener('click', () => save(true));
  on('project', (ev) => {
    if (ev && ev.cause === 'snapshot' && /^\d+$/.test(String(S.serverTimeUs))) skewUs = big(S.serverTimeUs) - nowUs();
    render(); renderSession(); renderAbout();
  });
  for (const t of ['runtime', 'operation', 'sync']) on(t, render);
  on('sync', renderSession);
  const timer = setInterval(renderSession, 30000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  render(); renderSession(); renderAbout();
}

// One Blob slice at a time; a stop never aborts or retries an accepted native write.
import { $, fmtBytes, intField, onFrame, toast } from './util.js';
import { S, on, isLocked } from './state.js';
import { evaluateTargetBytes, sendRawBytes, createSendTask } from './sendbar.js';

export const MAX_FILE_SEND_BYTES = 16 * 1024 * 1024;
const PACKET_SIZES = new Set([64, 128, 256, 512, 1024, 2048, 4096]);
const EMPTY_NOTE = '支持不超过 16 MiB 的非空文件，按原始字节分包发送；不追加校验或换行。';
let selectedFile = null, fileTask = null, selectionEpoch = 0, contextEpoch = 0;
let sendBusy = false, initialized = false;
let progressState = { total: 0, confirmed: 0, unknown: false, completedPackets: 0, totalPackets: 0, packet: 0 };

const setNote = text => { const node = $('fs-note'); if (node) node.textContent = text || ''; };
const countText = n => n.toLocaleString('zh-CN');
function settings() {
  const size = intField($('fs-size')?.value ?? '1024', 64, 4096, '每包字节数');
  if (!size.error && !PACKET_SIZES.has(size.value)) size.error = '每包字节数须为 64 / 128 / 256 / 512 / 1024 / 2048 / 4096';
  const delay = intField($('fs-delay')?.value ?? '10', 0, 5000, '包间延时');
  return { size, delay, error: size.error || delay.error };
}
function packetSize(cfg, ch) {
  return ch?.type === 'udp' ? Math.min(cfg.size.value, Number(S.limits.maxUdpDatagramBytes ?? 65507)) : cfg.size.value;
}
function fieldState(id, error) {
  const node = $(id); if (!node) return;
  node.setAttribute('aria-invalid', String(!!error));
  node.title = error || '';
}
function updateProgress(state) {
  progressState = { ...progressState, ...state };
  const bar = $('fs-progress'); if (!bar) return;
  const { confirmed, total, unknown } = progressState;
  bar.max = Math.max(1, total);
  bar.value = Math.min(confirmed, total);
  bar.setAttribute('aria-valuetext', `${unknown ? '至少' : ''}已确认写出 ${countText(confirmed)} / ${countText(total)} 字节${unknown ? '（已知下限，存在未知结果）' : ''}`);
}
const ownsView = run => fileTask === run && selectedFile === run.file
  && selectionEpoch === run.selectionEpoch && contextEpoch === run.contextEpoch
  && S.instanceId === run.instanceId && S.projectEpoch === run.projectEpoch;
const runProgress = run => ({ total: run.file.size, confirmed: run.confirmed, unknown: run.unknown,
  completedPackets: run.completedPackets, totalPackets: run.totalPackets, packet: run.packet });
function publish(run) { if (ownsView(run)) updateProgress(runProgress(run)); }
function summary(run) {
  return `${run.unknown ? '至少' : ''}已确认写出 ${countText(run.confirmed)} / ${countText(run.file.size)} 字节（已完成 ${run.completedPackets} / ${run.totalPackets} 包${run.unknown ? '，存在未知结果' : ''}）`;
}
function stoppedNote(run, pending = false) {
  if (!ownsView(run)) return;
  publish(run);
  setNote(`${run.stopReason || '已停止文件发送'}：${summary(run)}${pending ? '；已提交包的结果待确认' : ''}，未自动重发`);
}
function runningNote(run, reading = false) {
  if (!ownsView(run)) return;
  const remaining = run.totalPackets - run.completedPackets;
  const eta = run.completedPackets ? `${((Date.now() - run.startedAt) / run.completedPackets * remaining / 1000).toFixed(1)} s` : '—';
  setNote(`${reading ? '正在读取' : '正在发送'} ${run.file.name}：第 ${run.packet} / ${run.totalPackets} 包 · 已确认 ${countText(run.confirmed)} / ${countText(run.file.size)} B · 预计剩余 ${eta}`);
}
const render = onFrame(() => {
  const locked = isLocked(), running = !!fileTask?.task.active;
  const pending = fileTask?.phase === 'sending';
  const cfg = settings();
  fieldState('fs-size', cfg.size.error);
  fieldState('fs-delay', cfg.delay.error);
  for (const id of ['fs-file', 'fs-size', 'fs-delay']) if ($(id)) $(id).disabled = locked || running;
  const base = selectedFile && !cfg.error ? evaluateTargetBytes(1) : null;
  const size = base ? packetSize(cfg, base.ch) : 0;
  const st = base && !base.reason && Number.isSafeInteger(size) && size > 0
    ? evaluateTargetBytes(Math.min(selectedFile.size, size)) : base;
  const reason = cfg.error || (!selectedFile ? '请选择非空文件' : st?.reason)
    || (base && (!Number.isSafeInteger(size) || size <= 0) ? '通道分包上限无效' : '')
    || (sendBusy ? '上一笔发送尚未结束' : '');
  if ($('fs-start')) {
    $('fs-start').disabled = locked || running || pending || !!reason;
    $('fs-start').title = reason || (pending ? '等待已提交包的最终结果，停止不会撤回已接受写入' : '按原始文件字节分包发送');
  }
  if ($('fs-stop')) {
    $('fs-stop').disabled = !running;
    $('fs-stop').title = '仅停止后续包，已接受的写入仍等待最终结果；不会自动重发';
  }
});
function readyNote() {
  if (!selectedFile) return;
  const cfg = settings();
  setNote(cfg.error ? `✕ ${cfg.error}` : `已就绪：${selectedFile.name}（${fmtBytes(selectedFile.size)}，约 ${Math.ceil(selectedFile.size / cfg.size.value)} 包）`);
}
function replaceFile(blob, name, error = '') {
  const previous = fileTask;
  selectionEpoch++;
  // Install the new selection before stop() emits sendBusy: a synchronous listener
  // may start a newer task, which the old selection must never clear or invalidate.
  fileTask = null;
  selectedFile = blob ? Object.freeze({ blob, name: String(name || 'data.bin'), size: blob.size }) : null;
  updateProgress({ total: selectedFile?.size || 0, confirmed: 0, unknown: false, completedPackets: 0, totalPackets: 0, packet: 0 });
  if (error) setNote(`✕ ${error}`);
  else if (selectedFile) readyNote();
  else setNote(EMPTY_NOTE);
  previous?.task.stop();
  render();
}
function fileError(size) {
  if (!Number.isSafeInteger(size) || size < 0) return '无效的本地文件大小';
  if (size === 0) return '文件为空（0 字节），不会发送；请选择非空文件';
  if (size > MAX_FILE_SEND_BYTES) return `文件过大（${fmtBytes(size)}），最大支持 16 MiB（16,777,216 字节）`;
  return '';
}
// Test adapter only: Blob takes an immutable snapshot even if the caller edits bytes.
export function setSelectedFileBytes(name, bytes) {
  const error = !(bytes instanceof Uint8Array) ? '无效的文件字节缓冲' : fileError(bytes.length);
  if (error) { replaceFile(null, '', error); return { error }; }
  const blob = new Blob([bytes]);
  replaceFile(blob, name);
  return { ok: true, size: blob.size };
}
export function stopFileSend(message = '') {
  const run = fileTask; if (!run) return;
  const visible = ownsView(run);
  run.stopReason = message || run.stopReason || '已停止文件发送';
  run.task.stop();
  stoppedNote(run, run.phase === 'sending');
  // Blob reads cannot be aborted, but can be detached immediately. In-flight
  // writes stay awaited and retain their view only until selection/context changes.
  if (run.phase !== 'sending' && fileTask === run) fileTask = null;
  if (message && visible) toast(message);
  render();
}
function invalidateContext(message) {
  const run = fileTask;
  // Advance the barrier before stop() can synchronously wake a newer sender.
  contextEpoch++;
  if (run) {
    if (run.phase === 'sending') run.unknown = true;
    if (fileTask === run && selectedFile === run.file && selectionEpoch === run.selectionEpoch) {
      updateProgress(runProgress(run));
      setNote(`${message}：${summary(run)}${run.phase === 'sending' ? '；已提交包的结果待确认' : ''}，未自动重发`);
      if (message) toast(message);
    }
    if (fileTask === run) fileTask = null;
    run.task.stop();
  }
  render();
}
function writtenCount(result, packetLength) {
  if (result?.notSubmitted === true) return 0;
  const raw = result?.op?.bytesWritten;
  if (raw == null) return null;
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+$/.test(raw))) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 && value <= packetLength ? value : null;
}
function interrupted(run, reason) {
  if (!ownsView(run)) return;
  publish(run);
  setNote(`✕ 文件发送中断：${reason}（${summary(run)}，未自动重发）`);
  toast('文件发送已中断，未自动重发');
}
async function startFileSend() {
  if (fileTask?.task.active || fileTask?.phase === 'sending' || !selectedFile) return;
  const cfg = settings();
  if (cfg.error) { setNote(`✕ ${cfg.error}`); toast(cfg.error); render(); return; }
  // A 1-byte probe identifies UDP without first rejecting its smaller limit.
  const base = evaluateTargetBytes(1);
  const size = packetSize(cfg, base.ch);
  const error = base.reason || (sendBusy ? '上一笔发送尚未结束' : '')
    || (!Number.isSafeInteger(size) || size <= 0 ? '通道分包上限无效' : '')
    || evaluateTargetBytes(Math.min(selectedFile.size, size)).reason;
  if (error) { setNote(`⊘ 不可发送：${error}`); toast(error); render(); return; }
  const file = selectedFile, fileEpoch = selectionEpoch, viewEpoch = contextEpoch;
  let task;
  try { task = createSendTask('file'); }
  catch (err) { setNote(`⊘ 不可发送：${err?.message || '无法创建发送任务'}`); render(); return; }
  if (!task?.active) { setNote(`⊘ 不可发送：${task?.reason || '其他发送任务尚未结束'}`); render(); return; }
  if (selectedFile !== file || fileEpoch !== selectionEpoch || viewEpoch !== contextEpoch) { task.stop(); return; }
  const run = { task, file, target: Object.freeze({ ...task.target }), selectionEpoch: fileEpoch, contextEpoch: viewEpoch,
    instanceId: S.instanceId, projectEpoch: S.projectEpoch, size, delay: cfg.delay.value, totalPackets: Math.ceil(file.size / size),
    confirmed: 0, unknown: false, completedPackets: 0, packet: 0, phase: 'reading', stopReason: '', startedAt: Date.now() };
  fileTask = run;
  publish(run); render();
  const valid = () => ownsView(run) && task.valid();
  try {
    for (let offset = 0; offset < file.size;) {
      if (!valid()) { stoppedNote(run); return; }
      const end = Math.min(file.size, offset + run.size);
      run.packet = run.completedPackets + 1;
      run.phase = 'reading'; publish(run); runningNote(run, true);
      // No whole-file arrayBuffer(), prebuilt chunk array, or read-ahead queue.
      const buffer = await file.blob.slice(offset, end).arrayBuffer();
      if (!valid()) { stoppedNote(run); return; }
      if (buffer?.byteLength !== end - offset) throw new Error('文件分片读取长度不符');
      const chunk = new Uint8Array(buffer);
      if (chunk.length !== end - offset) throw new Error('文件分片读取长度不符');
      const st = evaluateTargetBytes(chunk.length, { target: run.target, task });
      if (st.reason) { interrupted(run, st.reason); return; }
      run.phase = 'sending'; runningNote(run);
      const result = await sendRawBytes(chunk, { target: run.target, wait: true, task });
      run.phase = 'ready';
      const written = writtenCount(result, chunk.length);
      if (written === null) run.unknown = true;
      else run.confirmed += written;
      if (!ownsView(run)) return;
      publish(run);
      if (!result?.ok || written === null || written !== chunk.length) {
        const reason = written === null ? `${result?.reason || '本包发送结束'}；本包写出字节数未知，存在未知结果`
          : !result?.ok ? (result?.reason || '写入失败') : `本包仅确认写出 ${written} / ${chunk.length} 字节（部分写入）`;
        interrupted(run, reason); return;
      }
      run.completedPackets++;
      offset = end;
      publish(run);
      if (!valid()) { stoppedNote(run); return; }
      if (offset < file.size && run.delay > 0) {
        run.phase = 'delay'; runningNote(run);
        await task.delay(run.delay);
      }
    }
    if (!valid()) { stoppedNote(run); return; }
    run.phase = 'done';
    setNote(`✓ 文件发送完成：${file.name}，${summary(run)}，耗时 ${((Date.now() - run.startedAt) / 1000).toFixed(2)} s`);
    toast(`文件发送完成（${fmtBytes(run.confirmed)}）`);
  } catch (err) {
    if (!ownsView(run)) return;
    if (run.phase === 'sending') run.unknown = true;
    interrupted(run, `${run.phase === 'sending' ? '写入结果未知' : '读取本地文件失败'}：${err?.message || '未知错误'}`);
  } finally {
    const current = ownsView(run);
    task.stop();
    // Clear only our own reference; never re-render a newer context from an old finally.
    if (fileTask === run) { fileTask = null; if (current) render(); }
  }
}
export function initFileSend() {
  if (initialized) { render(); return; }
  initialized = true;
  $('fs-file')?.addEventListener('change', e => {
    const file = e.target.files?.[0];
    if (!file) { replaceFile(null); return; }
    const error = fileError(file.size) || (typeof file.slice !== 'function' ? '无效的本地文件' : '');
    if (error) { e.target.value = ''; replaceFile(null, '', error); toast(error); return; }
    replaceFile(file, file.name);
  });
  const changed = () => {
    if (!fileTask && !progressState.confirmed && !progressState.unknown) readyNote();
    render();
  };
  for (const event of ['input', 'change']) $('fs-size')?.addEventListener(event, changed);
  for (const event of ['input', 'change']) $('fs-delay')?.addEventListener(event, changed);
  $('fs-start')?.addEventListener('click', startFileSend);
  $('fs-stop')?.addEventListener('click', () => stopFileSend());
  on('exclusiveSendStart', source => { if (source !== 'file') stopFileSend('其他发送任务已开始，文件发送已停止'); render(); });
  on('sendMode', mode => { if (mode !== 'file') stopFileSend(); render(); });
  for (const topic of ['selection', 'peerSelect', 'gap']) on(topic, () => invalidateContext('目标或事件流改变，文件发送已停止'));
  const checkRuntime = () => {
    if (fileTask?.task.active && !fileTask.task.valid()) stopFileSend('通道断开或不可写，文件发送已停止');
    render();
  };
  on('runtime', checkRuntime);
  on('peer', checkRuntime);
  on('sync', () => { if (S.sync !== 'ready') invalidateContext('会话或同步状态改变，文件发送已停止'); else render(); });
  on('project', event => {
    if (event?.cause === 'load') invalidateContext('工程已加载，文件发送已停止');
    else if (event?.instanceChanged || event?.projectChanged
        || (fileTask && (S.projectEpoch !== fileTask.projectEpoch || S.instanceId !== fileTask.instanceId)))
      invalidateContext('工程或会话已切换，文件发送已停止');
    else render();
  });
  on('sendBusy', busy => { sendBusy = !!busy; render(); });
  updateProgress(progressState);
  render();
}
export function getFileSendProgress() {
  return { ...progressState, active: !!fileTask?.task.active, pending: fileTask?.phase === 'sending' };
}

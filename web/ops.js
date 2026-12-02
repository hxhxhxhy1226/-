// ops.js: wait for operation events and recover results after a gap (docs/API.md §1, §9). A result
// is reported only once the operation reached a terminal state; 202 means queued.
// Nothing is ever resent automatically.
import { api, seg, errorText } from './api.js';
import { S, on, isTerminal, isLocked } from './state.js';

const waiters = new Map(); // operationId -> callback(op | null); null = result unknown
const querying = new Set();
let recoveryTimer = 0;

on('operation', (op) => {
  const fn = waiters.get(op.id);
  if (fn && isTerminal(op)) {
    waiters.delete(op.id);
    fn(op);
  }
});

// Call `fn` once with the terminal operation. The POST answer may arrive after the
// `operation` events for the same id, so the newest known state wins.
export function track(op, fn) {
  // A POST can finish after expiry closed the stream and abandoned the waiters.
  // Registering a new waiter then would leave an operation at “已排队” forever.
  if (isLocked() || !op || !op.id) { fn(null); return; }
  const known = S.operations.get(op.id);
  if (isTerminal(known)) { fn(known); return; }
  if (isTerminal(op)) { fn(op); return; }
  waiters.set(op.id, fn);
}

export const isWaiting = (id) => waiters.has(id);

// After an event gap: the snapshot lists every unfinished operation; anything else we
// still wait for ended during the gap and is fetched once. Missing (404) or a new
// backend instance means the result is unknown.
export async function reconcile(instanceChanged) {
  clearTimeout(recoveryTimer);
  let retry = false;
  for (const [id, fn] of [...waiters]) {
    if (instanceChanged) { waiters.delete(id); fn(null); continue; }
    const pending = S.operations.get(id);
    if (pending && !isTerminal(pending)) continue;
    if (querying.has(id)) continue;
    querying.add(id);
    try {
      const { data } = await api('GET', `/operations/${seg(id)}`);
      if (isTerminal(data.operation) && waiters.get(id) === fn) { waiters.delete(id); fn(data.operation); }
    } catch (e) {
      if (e.status === 404 && waiters.get(id) === fn) { waiters.delete(id); fn(null); }
      else if (waiters.get(id) === fn && !isLocked()) retry = true;
    } finally {
      querying.delete(id);
    }
  }
  // A transient failure querying a result after a gap must not strand the UI at
  // “已排队”. Only the read-only GET is retried; no command is ever resubmitted.
  if (retry && !isLocked()) recoveryTimer = setTimeout(() => reconcile(false), 2000);
}

export function abandonAll() {
  clearTimeout(recoveryTimer);
  for (const [id, fn] of [...waiters]) { waiters.delete(id); fn(null); }
}

// PUT /projects/settings with the current revision (API.md §11).
export async function putSettings(patch) {
  const { data } = await api('PUT', '/projects/settings', { expectedRevision: S.projectRevision, ...patch });
  return data.projectRevision;
}

// One settings change at a time: each needs the newest revision, and the page redraws
// from the project.updated event. Progress and outcome go to `note`; true on success.
let committing = false;
export async function commitSettings(patch, note, okText) {
  if (committing) { note.textContent = '上一项更改仍在提交，请稍候'; return false; }
  committing = true;
  note.textContent = '正在更新工程…';
  try {
    await putSettings(patch);
    note.textContent = `✓ ${okText}（保存工程后才写入文件）`;
    return true;
  } catch (e) {
    note.textContent = `✕ 未更新：${errorText(e)}`;
    return false;
  } finally { committing = false; }
}

// Text for bytesWritten of send/modbus operations (null = not known).
export const writtenText = (op) => (op && op.bytesWritten != null ? `本地已写 ${op.bytesWritten} 字节` : '写出字节数未知');

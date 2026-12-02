// state.js: page state built from GET /snapshot plus the numbered events
// (docs/API.md §3, §10). Modules subscribe with on(topic, fn).
import { big } from './util.js';
import { DISABLED } from './labels.js';

const listeners = new Map();
export function on(topic, fn) {
  if (!listeners.has(topic)) listeners.set(topic, new Set());
  listeners.get(topic).add(fn);
}
export function emit(topic, payload) {
  for (const fn of listeners.get(topic) || []) {
    try { fn(payload); } catch (e) { console.error(e); }
  }
}

export const S = {
  instanceId: null,
  lastEventId: 0n,          // last processed numbered event (BigInt)
  project: null,            // project document (file format)
  projectRevision: '0',
  savedRevision: null,
  dirty: false,
  projectFile: null,
  runtimes: new Map(),      // channelId -> runtime object
  counters: new Map(),      // channelId -> {rxBytes, txBytes, rxEvents, txEvents} as BigInt
  channelMap: new Map(),    // channelId -> channel config (O(1) lookup)
  operations: new Map(),    // operationId -> latest operation object
  capabilities: {},
  limits: {},
  server: null,
  sessionExpiresAtUs: null,
  serverTimeUs: null,
  selectedChannelId: null,
  sync: 'starting',         // starting | syncing | ready | expired | shutdown | nosession
};

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
export const isTerminal = (op) => !!op && TERMINAL.has(op.state);
export const channels = () => (S.project ? S.project.channels : []);
export const channelById = (id) => S.channelMap.get(id) || channels().find((c) => c.id === id) || null;
export const runtime = (id) => S.runtimes.get(id) || null;
export const isLocked = () => S.sync === 'expired' || S.sync === 'shutdown' || S.sync === 'nosession';

export function setSync(next) {
  if (isLocked() || S.sync === next) return;
  S.sync = next;
  emit('sync', next);
}

export function select(id) {
  if (S.selectedChannelId === id) return;
  S.selectedChannelId = id;
  emit('selection', id);
}

// Why nothing can be sent right now, before any channel-specific check (API.md §13).
export function sendLock() {
  if (S.sync === 'expired') return DISABLED.expired;
  if (S.sync === 'nosession') return DISABLED.nosession;
  if (S.sync === 'shutdown') return DISABLED.shutdown;
  if (S.sync !== 'ready') return DISABLED.syncing;
  return null;
}

function setRuntimes(list) {
  S.runtimes = new Map();
  S.counters = new Map();
  for (const rt of list || []) {
    S.runtimes.set(rt.id, { ...rt, peers: Array.isArray(rt.peers) ? [...rt.peers] : [] });
    const c = rt.counters || {};
    S.counters.set(rt.id, { rxBytes: big(c.rxBytes), txBytes: big(c.txBytes), rxEvents: big(c.rxEvents), txEvents: big(c.txEvents) });
  }
}

function setProject(src, preferFileSelection) {
  S.project = src.project;
  S.channelMap = new Map((S.project && Array.isArray(S.project.channels) ? S.project.channels : []).map((c) => [c.id, c]));
  S.projectRevision = src.projectRevision;
  S.savedRevision = src.savedRevision ?? null;
  S.dirty = !!src.dirty;
  S.projectFile = src.projectFile ?? null;
  const fileSel = S.project.uiState && S.project.uiState.selectedChannelId;
  if (preferFileSelection && channelById(fileSel)) S.selectedChannelId = fileSel;
  else if (!channelById(S.selectedChannelId)) S.selectedChannelId = channelById(fileSel) ? fileSel : (channels()[0] ? channels()[0].id : null);
}

function storeOperation(op) {
  S.operations.delete(op.id);
  S.operations.set(op.id, op);
  if (S.operations.size > 1000) {
    for (const [id, o] of S.operations) {
      if (S.operations.size <= 800) break;
      if (isTerminal(o)) S.operations.delete(id);
    }
  }
}

function refreshModbusBusy(channelId) {
  const rt = S.runtimes.get(channelId);
  if (!rt) return;
  rt.modbusBusy = [...S.operations.values()].some((o) => o.kind === 'modbus' && o.channelId === channelId && !isTerminal(o));
  emit('runtime', channelId);
}

// Returns true when the snapshot belongs to a different backend instance.
export function applySnapshot(snap) {
  const instanceChanged = S.instanceId !== null && S.instanceId !== snap.instanceId;
  S.instanceId = snap.instanceId;
  S.lastEventId = big(snap.eventId);
  S.capabilities = snap.capabilities || {};
  S.limits = snap.limits || {};
  S.server = snap.server || null;
  S.sessionExpiresAtUs = (snap.session && snap.session.expiresAtUs) || null;
  S.serverTimeUs = snap.serverTimeUs || null;
  setProject(snap, S.project === null || instanceChanged);
  setRuntimes(snap.channels);
  S.operations = new Map();
  for (const op of snap.operations || []) storeOperation(op);
  emit('project', { cause: 'snapshot' });
  emit('selection', S.selectedChannelId);
  return instanceChanged;
}

export function applyEvent(ev) {
  const rt = ev.channelId ? S.runtimes.get(ev.channelId) : null;
  switch (ev.type) {
    case 'data': {
      const c = S.counters.get(ev.channelId);
      if (c) {
        const n = BigInt(ev.byteCount || 0);
        if (ev.direction === 'rx') { c.rxBytes += n; c.rxEvents += 1n; } else { c.txBytes += n; c.txEvents += 1n; }
      }
      emit('data', ev);
      emit('counters', ev.channelId);
      break;
    }
    case 'channel.state':
      if (!rt) break;
      rt.state = ev.state;
      rt.stateReason = ev.stateReason ?? null;
      rt.endpoint = ev.endpoint ?? null;
      if (ev.state === 'stopped' || ev.state === 'error') rt.peers = [];
      emit('runtime', ev.channelId);
      break;
    case 'peer.connected':
      if (rt && !rt.peers.some((p) => p.peerId === ev.peer.peerId)) rt.peers.push(ev.peer);
      emit('runtime', ev.channelId);
      emit('peer', ev);
      break;
    case 'peer.disconnected':
      if (rt) rt.peers = rt.peers.filter((p) => p.peerId !== ev.peerId);
      emit('runtime', ev.channelId);
      emit('peer', ev);
      break;
    case 'peer.rejected': emit('peer', ev); break;
    case 'line.error': emit('lineError', ev); break;
    case 'operation':
      storeOperation(ev.operation);
      if (ev.operation.kind === 'modbus' && ev.operation.channelId) refreshModbusBusy(ev.operation.channelId);
      emit('operation', ev.operation);
      break;
    case 'modbus.frame': emit('frame', ev); break;
    case 'project.updated': {
      const before = S.selectedChannelId;
      setProject(ev, ev.cause === 'load');
      setRuntimes(ev.channels);
      emit('project', ev);
      if (before !== S.selectedChannelId) emit('selection', S.selectedChannelId);
      break;
    }
    case 'project.saved':
      S.projectRevision = ev.projectRevision;
      S.savedRevision = ev.savedRevision ?? null;
      S.dirty = !!ev.dirty;
      S.projectFile = ev.projectFile ?? null;
      emit('project', ev);
      break;
    default: break; // unknown types are ignored; the cursor still advances
  }
}

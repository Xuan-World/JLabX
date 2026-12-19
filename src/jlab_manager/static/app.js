import { Dock, SNAP_LAYOUTS, normalizeLayoutId } from './dock.js?v=25';
import {
  createTerminalWidget,
  clampFontSize,
  DEFAULT_TERM_FONT,
  MIN_TERM_FONT,
  MAX_TERM_FONT,
  TERM_FONT_PRESETS,
  DEFAULT_TERM_SETTINGS,
  normalizeTermSettings,
  resolveFontFamily,
} from './term-widget.js?v=34';

const $ = selector => document.querySelector(selector);
const machines = new Map();
const presets = new Map();
const collapsed = new Set();
const expandedBgTerminals = new Set();
const cleaningBgTerminals = new Map();
const expandedFoldedTerminals = new Set();
const cleaningFoldedTerminals = new Map();
const jlxOpenedTerminals = new Set();
const terminals = new Map();
const creatingTerminal = new Set();
const reconnectingLabs = new Set();
const directories = new Map();

let machineId = null;
let labId = null;
let activePresetId = null;
let inspectorOpen = false;
let board = 'files';
let fileFilter = '';
let preferenceWrite = Promise.resolve();
let aliasTarget = null;
let registrationMachineId = null;
let observationTimer = null;
let observationInFlight = false;
let observationGeneration = 0;
let bootstrapGeneration = 0;
let lastToastAt = 0;

const UI_STORAGE_KEY = 'jlx:ui:v1';
const TAB_STORAGE_KEY = 'jlx:tab:v3';
const LAST_WORKSPACE_KEY = 'jlx:last-workspace:v1';
const DESKTOPS_STORAGE_KEY = 'jlx:desktops:v1';
const serverTermAliases = new Map();
const terminalOrders = new Map();
const foldedTerminals = new Map();
const markedTerminals = new Map();
const foldedSyncSeq = new Map();
const markedSyncSeq = new Map();
let desktops = [];
let activeDesktopId = '';
let serverSupportsDesktops = true;
let workspaceSyncTimer = 0;
let lastSyncedWsJson = '';
let booting = true;

const SVG = {
  caret: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.2 2.5L7.8 6l-3.6 3.5"/></svg>',
  plus: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>',
  terminal: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5l3.2 3L3 11M8.2 11h4.5"/></svg>',
  folder: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.3 1.5h4.9A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7z"/></svg>',
  notebook: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2" width="10" height="12" rx="1.6"/><path d="M5.5 5.5h5M5.5 8.5h3.5M5.5 11h2"/></svg>',
  python: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9 2.5V6h3"/><path d="M5.8 9.2l1.4 1.3-1.4 1.3M8.8 11.8h1.8"/></svg>',
  file: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9 2.5V6h3"/></svg>',
  preset: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="5" height="11" rx="1.3"/><rect x="9" y="2.5" width="5" height="4.8" rx="1.3"/><rect x="9" y="8.7" width="5" height="4.8" rx="1.3"/></svg>',
  workspace: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M2 6h12M6 6v7.5"/></svg>',
  splitRight: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M8 2.5v11"/></svg>',
  splitDown: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M2 8h12"/></svg>',
  external: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M12.5 9v3.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1H7"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.8v2.7h-2.7"/></svg>',
  edit: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5l2 2-7.5 7.5-2.8.8.8-2.8 7.5-7.5z"/></svg>',
  eye: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 8s2.5-4.2 6.2-4.2S14.2 8 14.2 8s-2.5 4.2-6.2 4.2S1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/></svg>',
  eyeOff: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 2.2l11.6 11.6"/><path d="M6.3 4.1A6.4 6.4 0 0 1 8 3.8c3.7 0 6.2 4.2 6.2 4.2a11 11 0 0 1-1.7 2.1M9.7 11.9A6.4 6.4 0 0 1 8 12.2C4.3 12.2 1.8 8 1.8 8a11 11 0 0 1 1.8-2.2"/><path d="M6.7 6.7a1.9 1.9 0 0 0 2.6 2.6"/></svg>',
  copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7"/></svg>',
  close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  upload: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 10.5v-7M4.8 6.5L8 3.3l3.2 3.2"/><path d="M3 11.5v1.3a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.3"/></svg>',
  trash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5"/></svg>',
  stack: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="12" height="9.5" rx="1.8"/><path d="M4.5 2h7M8 6.5v4.5M5.75 8.75h4.5"/></svg>',
  grip: '<svg viewBox="0 0 10 14" fill="currentColor"><circle cx="3" cy="3" r="1.15"/><circle cx="7" cy="3" r="1.15"/><circle cx="3" cy="7" r="1.15"/><circle cx="7" cy="7" r="1.15"/><circle cx="3" cy="11" r="1.15"/><circle cx="7" cy="11" r="1.15"/></svg>',
};

const machine = () => machines.get(machineId);
const findLab = id => {
  for (const m of machines.values()) {
    const found = m.labs.find(item => item.id === id);
    if (found) return { machine: m, lab: found };
  }
  return null;
};
const lab = () => findLab(labId)?.lab || machine()?.labs[0] || null;
const allLabs = () => Array.from(machines.values()).flatMap(m => m.labs.map(l => ({ m, l })));
const resource = (id, path) => `/api/v1/labs/${encodeURIComponent(id)}/${path}`;
function labNativeUrl(l, filePath = '') {
  const base = l?.native_url || `/api/v1/labs/${encodeURIComponent(l.id)}/native`;
  return filePath ? `${base}?${new URLSearchParams({ path: filePath })}` : base;
}
const isLabOfflineState = item => (
  !item
  || item.status === 'offline'
  || item.status === 'error'
  || item.status === 'auth_required'
  || Boolean(terminals.get(item.id)?.error)
);
const capabilityUnavailable = (item, name) => !isLabOfflineState(item) && item?.status === 'online' && item?.capabilities?.[name] === false;
const observedStatePending = item => ['pending', 'unverified'].includes(item?.observed?.state);

function pendingObservations() {
  return Array.from(machines.values()).some(item => item.labs.some(observedStatePending));
}
function observedMachineIp(item) {
  return item?.labs.map(l => l.observed?.ip).find(Boolean) || null;
}

function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function svgSpan(cls, markup) {
  const span = element('span', cls);
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = markup;
  return span;
}
function button(cls, text, label, action) {
  const node = element('button', cls, text);
  node.type = 'button';
  node.title = label;
  node.setAttribute('aria-label', label);
  node.onclick = action;
  return node;
}
function message(text, failure = false) {
  return element('p', `message${failure ? ' failure' : ''}`, text);
}
function toast(text) {
  const host = $('#toast');
  if (!host) return;
  const now = performance.now();
  const delay = Math.max(0, lastToastAt + 90 - now);
  lastToastAt = now + delay;

  const dismiss = item => {
    if (!item.isConnected || item.dataset.leaving) return;
    item.dataset.leaving = '1';
    item.classList.remove('visible');
    item.classList.add('is-leaving');
    setTimeout(() => {
      item.remove();
      if (!host.childElementCount) host.classList.remove('visible');
    }, 220);
  };

  const show = () => {
    while (host.childElementCount >= 6) {
      const oldest = host.firstElementChild;
      if (oldest) oldest.remove();
      else break;
    }
    const item = element('div', 'toast-item', text);
    host.append(item);
    host.classList.add('visible');
    requestAnimationFrame(() => item.classList.add('visible'));
    setTimeout(() => dismiss(item), 3400);
  };

  if (delay > 0) setTimeout(show, delay);
  else show();
}
async function api(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    ...(data !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  if (response.status === 204) return;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : `请求失败（HTTP ${response.status}）`);
  return body;
}
function remember() {
  const data = { machine_id: machineId, lab_id: labId };
  preferenceWrite = preferenceWrite.then(() => api('/api/v1/preferences', 'PUT', data)).catch(() => {});
}

// ---- UI Preferences & Terminal Remark Aliases ----
function readUiPrefs() {
  try { return JSON.parse(localStorage.getItem(UI_STORAGE_KEY) || '{}') || {}; }
  catch { return {}; }
}
function writeUiPrefs(patch) {
  try { localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ ...readUiPrefs(), ...patch })); }
  catch {}
}
function compareTermNames(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}
function getTerminalOrder(lid) {
  if (terminalOrders.has(lid)) return terminalOrders.get(lid);
  const pending = readUiPrefs().terminalOrderPending?.[lid];
  return Array.isArray(pending) ? pending : [];
}
function sortTerminalItems(lid, items) {
  if (!Array.isArray(items) || items.length < 2) return Array.isArray(items) ? items.slice() : [];
  const order = getTerminalOrder(lid);
  const rank = new Map();
  for (let i = 0; i < order.length; i++) rank.set(order[i], i);
  return items.slice().sort((a, b) => {
    const ra = rank.has(a.name) ? rank.get(a.name) : -1;
    const rb = rank.has(b.name) ? rank.get(b.name) : -1;
    if (ra >= 0 && rb >= 0) return ra - rb;
    if (ra >= 0) return -1;
    if (rb >= 0) return 1;
    return compareTermNames(a.name, b.name);
  });
}
function setPendingTerminalOrder(lid, orderedNames) {
  const pending = { ...(readUiPrefs().terminalOrderPending || {}) };
  if (Array.isArray(orderedNames)) pending[lid] = orderedNames;
  else delete pending[lid];
  writeUiPrefs({ terminalOrderPending: Object.keys(pending).length ? pending : null });
}
function offlineTerminalCache(l) {
  const mem = terminals.get(l.id);
  if (Array.isArray(mem?.items) && mem.items.length) {
    return { ...mem, items: sortTerminalItems(l.id, mem.items) };
  }
  const cached = Array.isArray(l?.cached_terminals) ? l.cached_terminals : [];
  return { hasWorkspace: cached.some(it => 'open_in_lab' in it), current: null, items: sortTerminalItems(l.id, cached) };
}

function getTermAlias(lid, name) {
  const k = `${lid}:${name}`;
  return serverTermAliases.get(k) || (readUiPrefs().termAliases || {})[k] || '';
}
function setTermAlias(lid, name, alias) {
  const map = { ...(readUiPrefs().termAliases || {}) };
  const k = `${lid}:${name}`;
  if (alias) {
    map[k] = alias;
    serverTermAliases.set(k, alias);
  } else {
    delete map[k];
    serverTermAliases.delete(k);
  }
  writeUiPrefs({ termAliases: map });
}
function removeTermAliases(lid, names) {
  if (!names) return;
  const keys = [...names].map(name => `${lid}:${name}`);
  if (!keys.length) return;
  for (const k of keys) serverTermAliases.delete(k);
  const map = { ...(readUiPrefs().termAliases || {}) };
  let changed = false;
  for (const k of keys) {
    if (k in map) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) writeUiPrefs({ termAliases: map });
}
function removeTermAlias(lid, name) {
  removeTermAliases(lid, [name]);
}
const FOLDED_TERM_STORE = {
  map: foldedTerminals,
  seqMap: foldedSyncSeq,
  pendingKey: 'foldedTerminalsPending',
  legacyKey: 'foldedTerminals',
  labField: 'folded_terminals',
  endpoint: 'terminals/folded',
};
const MARKED_TERM_STORE = {
  map: markedTerminals,
  seqMap: markedSyncSeq,
  pendingKey: 'markedTerminalsPending',
  legacyKey: 'markedTerminals',
  labField: 'marked_terminals',
  endpoint: 'terminals/marked',
};
function cleanTerminalNameList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}
function setPendingTerminalNameList(store, lid, names) {
  const pending = { ...(readUiPrefs()[store.pendingKey] || {}) };
  if (Array.isArray(names)) pending[lid] = names;
  else delete pending[lid];
  writeUiPrefs({ [store.pendingKey]: Object.keys(pending).length ? pending : null });
}
function clearLegacyTerminalNameList(store, lid) {
  const legacy = readUiPrefs()[store.legacyKey];
  if (!legacy || !(lid in legacy)) return;
  const next = { ...legacy };
  delete next[lid];
  writeUiPrefs({ [store.legacyKey]: Object.keys(next).length ? next : null });
}
function readTerminalNameList(store, lid) {
  if (store.map.has(lid)) return store.map.get(lid);
  const prefs = readUiPrefs();
  const pending = prefs[store.pendingKey]?.[lid];
  if (Array.isArray(pending)) return pending;
  const legacy = prefs[store.legacyKey]?.[lid];
  return Array.isArray(legacy) ? legacy : [];
}
function syncTerminalNameListToServer(store, lid, names) {
  const seq = (store.seqMap.get(lid) || 0) + 1;
  store.seqMap.set(lid, seq);
  setPendingTerminalNameList(store, lid, names);
  api(resource(lid, store.endpoint), 'PUT', { names })
    .then(() => {
      if (store.seqMap.get(lid) === seq) setPendingTerminalNameList(store, lid, null);
    })
    .catch(() => {});
}
function updateTerminalNameList(store, lid, updater, { sync = true } = {}) {
  const cur = readTerminalNameList(store, lid);
  const next = cleanTerminalNameList(updater(cur));
  if (next.length === cur.length && next.every((n, i) => n === cur[i])) return;
  if (next.length) store.map.set(lid, next);
  else store.map.delete(lid);
  const hit = findLab(lid)?.lab;
  if (hit) hit[store.labField] = next.slice();
  clearLegacyTerminalNameList(store, lid);
  if (sync) {
    syncTerminalNameListToServer(store, lid, next);
  } else {
    const pending = readUiPrefs()[store.pendingKey]?.[lid];
    if (Array.isArray(pending)) setPendingTerminalNameList(store, lid, next);
  }
}
function hydrateTerminalNameListFromLab(store, l) {
  const prefs = readUiPrefs();
  const pending = prefs[store.pendingKey]?.[l.id];
  const hasPending = Array.isArray(pending);
  const serverList = cleanTerminalNameList(l[store.labField]);
  const legacyRaw = prefs[store.legacyKey]?.[l.id];
  const legacyList = Array.isArray(legacyRaw) ? cleanTerminalNameList(legacyRaw) : [];

  let effective;
  let shouldPush = false;
  if (hasPending) {
    effective = cleanTerminalNameList(pending);
    shouldPush = true;
  } else if (serverList.length) {
    effective = serverList;
    if (legacyRaw !== undefined) clearLegacyTerminalNameList(store, l.id);
  } else if (legacyList.length) {
    effective = legacyList;
    shouldPush = true;
    clearLegacyTerminalNameList(store, l.id);
  } else {
    effective = [];
    if (legacyRaw !== undefined) clearLegacyTerminalNameList(store, l.id);
  }

  if (effective.length) store.map.set(l.id, effective.slice());
  else store.map.delete(l.id);
  l[store.labField] = effective.slice();
  if (shouldPush) syncTerminalNameListToServer(store, l.id, effective);
}
function getFoldedTerminalSet(lid) {
  return new Set(readTerminalNameList(FOLDED_TERM_STORE, lid));
}
function setTerminalFolded(lid, name, folded) {
  updateTerminalNameList(FOLDED_TERM_STORE, lid, cur => (
    folded ? (cur.includes(name) ? cur : [...cur, name]) : cur.filter(n => n !== name)
  ));
}
function removeFoldedTerminalNames(lid, names, options = {}) {
  const removeSet = names instanceof Set ? names : new Set(names || []);
  if (!removeSet.size) return;
  updateTerminalNameList(FOLDED_TERM_STORE, lid, cur => cur.filter(n => !removeSet.has(n)), options);
}
function pruneFoldedTerminalNames(lid, liveNames) {
  if (!Array.isArray(liveNames)) return;
  const live = new Set(liveNames);
  updateTerminalNameList(FOLDED_TERM_STORE, lid, cur => cur.filter(n => live.has(n)));
}
function isTerminalMarked(lid, name) {
  return readTerminalNameList(MARKED_TERM_STORE, lid).includes(name);
}
function setTerminalMarked(lid, name, marked) {
  updateTerminalNameList(MARKED_TERM_STORE, lid, cur => (
    marked ? (cur.includes(name) ? cur : [...cur, name]) : cur.filter(n => n !== name)
  ));
}
function removeMarkedTerminalNames(lid, names, options = {}) {
  const removeSet = names instanceof Set ? names : new Set(names || []);
  if (!removeSet.size) return;
  updateTerminalNameList(MARKED_TERM_STORE, lid, cur => cur.filter(n => !removeSet.has(n)), options);
}
function pruneMarkedTerminalNames(lid, liveNames) {
  if (!Array.isArray(liveNames)) return;
  const live = new Set(liveNames);
  updateTerminalNameList(MARKED_TERM_STORE, lid, cur => cur.filter(n => live.has(n)));
}
function terminalLabel(lid, name) {
  const alias = getTermAlias(lid, name);
  return alias || `终端 ${name}`;
}
function formatRelativeTime(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Date.now() - Date.parse(iso));
  if (!Number.isFinite(diff)) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(diff / 3600000);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function getTermSettings() {
  const prefs = readUiPrefs();
  const isMobile = matchMedia('(max-width: 640px)').matches;
  const raw = {
    ...(prefs.termSettings || {}),
    ...(prefs.termFontSize && !prefs.termSettings?.fontSize ? { fontSize: prefs.termFontSize } : {}),
  };
  return normalizeTermSettings(raw, isMobile);
}

function syncSettingsDialogUi(s = getTermSettings()) {
  const famSel = $('#set-font-family');
  if (famSel && famSel.options.length === 0) {
    for (const p of TERM_FONT_PRESETS) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      famSel.append(opt);
    }
  }
  if (famSel) famSel.value = s.fontFamilyId;
  const valEl = $('#set-font-val');
  if (valEl) valEl.textContent = `${s.fontSize} px`;
  const decBtn = $('#set-font-dec');
  if (decBtn) decBtn.disabled = s.fontSize <= MIN_TERM_FONT;
  const incBtn = $('#set-font-inc');
  if (incBtn) incBtn.disabled = s.fontSize >= MAX_TERM_FONT;
  const lhSel = $('#set-line-height');
  if (lhSel) lhSel.value = String(s.lineHeight);
  const csSel = $('#set-cursor-style');
  if (csSel) csSel.value = s.cursorStyle;
  const sbSel = $('#set-scrollback');
  if (sbSel) sbSel.value = String(s.scrollback);
  const cbChk = $('#set-cursor-blink');
  if (cbChk) cbChk.checked = Boolean(s.cursorBlink);
  const cosChk = $('#set-copy-on-select');
  if (cosChk) cosChk.checked = Boolean(s.copyOnSelect);
  const canvasChk = $('#set-canvas-renderer');
  if (canvasChk) canvasChk.checked = Boolean(s.canvasRenderer);

  const preview = $('#settings-preview');
  if (preview) {
    preview.style.fontFamily = resolveFontFamily(s.fontFamilyId);
    preview.style.fontSize = `${s.fontSize}px`;
    preview.style.lineHeight = String(s.lineHeight);
  }
  const cur = $('#sp-cursor');
  if (cur) {
    cur.textContent = s.cursorStyle === 'bar' ? '▏' : s.cursorStyle === 'underline' ? '▁' : '█';
    cur.classList.toggle('blink', Boolean(s.cursorBlink));
  }
}

function updateTermSettings(patch) {
  const isMobile = matchMedia('(max-width: 640px)').matches;
  const next = normalizeTermSettings({ ...getTermSettings(), ...patch }, isMobile);
  writeUiPrefs({ termSettings: next, termFontSize: next.fontSize });
  syncSettingsDialogUi(next);
  dock?.setTerminalOptions(next);
  window.dispatchEvent(new CustomEvent('jlx:term-settings'));
  if (patch && patch.scrollback !== undefined) {
    preferenceWrite = preferenceWrite
      .then(() => api('/api/v1/preferences', 'PUT', { term_scrollback: next.scrollback }))
      .catch(() => {});
  }
}

function applyUiPrefs() {
  const prefs = readUiPrefs();
  if (Number.isFinite(prefs.leftWidth)) {
    document.documentElement.style.setProperty('--left-width', `${Math.max(210, Math.min(400, prefs.leftWidth))}px`);
  }
  if (Number.isFinite(prefs.rightWidth)) {
    document.documentElement.style.setProperty('--right-width', `${Math.max(220, Math.min(460, prefs.rightWidth))}px`);
  }
  if (prefs.leftCollapsed) {
    $('#shell').classList.add('left-collapsed');
  }
  syncSettingsDialogUi();
}

function setupSidebarResizer(handleId, side, cssVar, prefKey, minPx, maxPx, defaultPx) {
  const handle = $(handleId);
  if (!handle) return;
  let raf = 0, pending = null;
  handle.addEventListener('dblclick', () => {
    document.documentElement.style.setProperty(cssVar, `${defaultPx}px`);
    writeUiPrefs({ [prefKey]: defaultPx });
  });
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    const shell = $('#shell');
    const panel = side === 'left' ? $('#session-panel') : $('#inspector');
    const startW = panel.getBoundingClientRect().width;
    const startX = event.clientX;
    const ac = new AbortController();
    const opts = { signal: ac.signal };
    shell.classList.add('panel-resizing');
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener('pointermove', e => {
      if (e.pointerId !== event.pointerId) return;
      const dx = e.clientX - startX;
      pending = Math.round(Math.max(minPx, Math.min(maxPx, side === 'left' ? startW + dx : startW - dx)));
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (pending !== null) document.documentElement.style.setProperty(cssVar, `${pending}px`);
        });
      }
    }, opts);
    const end = e => {
      if (e.pointerId !== event.pointerId) return;
      ac.abort();
      cancelAnimationFrame(raf);
      raf = 0;
      shell.classList.remove('panel-resizing');
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      if (pending !== null) {
        document.documentElement.style.setProperty(cssVar, `${pending}px`);
        writeUiPrefs({ [prefKey]: pending });
        pending = null;
      }
    };
    handle.addEventListener('pointerup', end, opts);
    handle.addEventListener('pointercancel', end, opts);
    handle.addEventListener('lostpointercapture', end, opts);
  });
}

// ---- Document Builders ----
const validPart = s => typeof s === 'string' && s && s !== '.' && s !== '..' && !/[\\/%?#:\x00-\x1f\x7f]/.test(s);
const validPath = s => typeof s === 'string' && s.length <= 4096 && s.split('/').every(validPart);

function docKeyWorkspace(l) { return `lab:${l.id}:workspace`; }
function docKeyTerminal(l, name) { return `lab:${l.id}:terminal:${name}`; }
function docKeyFile(l, path) { return `lab:${l.id}:file:${path}`; }

function labBadgeName(m, l) {
  if (!m) return l.display_name;
  if ((m.labs || []).length <= 1) return m.display_name || l.display_name;
  return `${m.display_name} · ${l.display_name}`;
}

function nativeDoc(l, m = machines.get(l.machine_id)) {
  return {
    key: docKeyWorkspace(l),
    labId: l.id,
    machineId: l.machine_id,
    machineName: m?.display_name || l.display_name,
    labName: l.display_name,
    kind: 'workspace',
    target: '',
    title: `${l.display_name} (原生 Lab)`,
    url: l.embed_url || l.open_url,
  };
}

function terminalDoc(l, name, m = machines.get(l.machine_id), fresh = false) {
  const query = new URLSearchParams({ lab: l.id, name, ...(fresh ? { fresh: '1' } : {}) });
  return {
    key: docKeyTerminal(l, name),
    labId: l.id,
    machineId: l.machine_id,
    machineName: m?.display_name || l.display_name,
    labName: l.display_name,
    kind: 'terminal',
    target: name,
    title: terminalLabel(l.id, name),
    url: `/terminal.html?${query}`,
  };
}

function fileDoc(l, path, m = machines.get(l.machine_id)) {
  const query = new URLSearchParams({ lab: l.id, path });
  const filename = path.split('/').pop();
  return {
    key: docKeyFile(l, path),
    labId: l.id,
    machineId: l.machine_id,
    machineName: m?.display_name || l.display_name,
    labName: l.display_name,
    kind: filename.endsWith('.ipynb') ? 'notebook' : 'file',
    target: path,
    title: filename,
    url: `/viewer.html?${query}`,
  };
}

function isLabUnavailableForRestore(l) {
  if (!l || l.status === 'offline' || l.status === 'auth_required') return true;
  if (terminals.get(l.id)?.error) return true;
  return false;
}

function resolveDocKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.startsWith('lab:')) return null;
  const rest = rawKey.slice(4);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const lid = rest.slice(0, sep);
  const tail = rest.slice(sep + 1);
  const hit = findLab(lid);
  if (!hit) return null;
  if (tail === 'workspace') return isLabUnavailableForRestore(hit.lab) ? null : nativeDoc(hit.lab, hit.machine);
  if (tail.startsWith('terminal:')) {
    const name = tail.slice(9);
    if (!validPart(name) || capabilityUnavailable(hit.lab, 'terminals')) return null;
    const cache = terminals.get(hit.lab.id);
    if (!isLabOfflineState(hit.lab) && cache?.items && !cache.error && !cache.items.some(it => it.name === name)) return null;
    return terminalDoc(hit.lab, name, hit.machine);
  }
  if (tail.startsWith('file:')) {
    if (isLabUnavailableForRestore(hit.lab)) return null;
    const p = tail.slice(5);
    return validPath(p) ? fileDoc(hit.lab, p, hit.machine) : null;
  }
  return null;
}

function resolveWindowSpec(w, { skipOffline = false } = {}) {
  if (!w || typeof w !== 'object') return null;
  const hit = findLab(w.lab_id);
  if (!hit) return null;
  if (skipOffline && isLabUnavailableForRestore(hit.lab)) return null;
  if (w.kind === 'terminal' && validPart(w.target)) {
    if (capabilityUnavailable(hit.lab, 'terminals')) return null;
    const cache = terminals.get(hit.lab.id);
    if (!isLabOfflineState(hit.lab) && cache?.items && !cache.error && !cache.items.some(it => it.name === w.target)) return null;
    return terminalDoc(hit.lab, w.target, hit.machine);
  }
  if (isLabUnavailableForRestore(hit.lab)) return null;
  if (w.kind === 'file' && validPath(w.target)) return fileDoc(hit.lab, w.target, hit.machine);
  if (w.kind === 'workspace') return nativeDoc(hit.lab, hit.machine);
  return null;
}

const resolveLiveWindow = w => resolveWindowSpec(w, { skipOffline: false });
const resolvePresetWindow = w => resolveWindowSpec(w, { skipOffline: true });

// ---- Central Dock Instance ----
let dock = null;

function ensureDock() {
  if (!dock) {
    const host = element('div', 'lab-dock');
    $('#decks').append(host);
    dock = new Dock(host, {
      onFocus: (_key, _pane, activeDoc) => {
        if (activeDoc?.labId && activeDoc.labId !== labId) {
          const hit = findLab(activeDoc.labId);
          if (hit) setContextLab(hit.machine.id, hit.lab.id, false);
        }
        renderSessions();
        updateWorkspaceChrome();
      },
      onStateChange: () => {
        renderSessions();
        updateWorkspaceChrome();
        saveTab();
      },
      onPinChange: (_slot, pinned, doc) => {
        toast(pinned ? `已锁定窗口「${doc?.title || '窗口'}」` : `已解除窗口锁定`);
        updateWorkspaceChrome();
      },
      onExternalDrop: () => {
        activePresetId = null;
        renderPresets();
        closeDrawers();
        renderSessions();
      },
      renderWelcomeStage: container => renderWelcomeHero(container),
      renderEmptyQuick: (slotIndex, container) => renderEmptySlotQuick(slotIndex, container),
      getQuickAddItems: slotIndex => buildQuickAddTabItems(slotIndex),
      onReconnectLab: lid => {
        const hit = findLab(lid);
        if (hit) void reconnectMachineLab(hit.lab, hit.machine);
      },
      mountTerminal: (layer, opts) => {
        const hit = findLab(opts.labId);
        const isOfflineNow = Boolean(hit?.lab && isLabOfflineState(hit.lab));
        return createTerminalWidget(layer, {
          ...opts,
          initialOffline: isOfflineNow,
          termSettings: getTermSettings(),
          checkReconnect: async () => {
            const cur = findLab(opts.labId);
            if (!cur) return { ok: false, message: '实例已移除' };
            await fetchTerminals(cur.lab);
            const cache = terminals.get(cur.lab.id);
            if (cache?.error || cur.lab.status === 'offline' || cur.lab.status === 'auth_required') {
              return { ok: false, message: '机器已下线' };
            }
            if (Array.isArray(cache?.items) && !cache.items.some(it => it.name === opts.name)) {
              return { ok: false, message: '终端已结束', terminalGone: true };
            }
            return { ok: true };
          },
        });
      },
    });
  }
  return dock;
}

function buildQuickAddTabItems(slotIndex) {
  const items = [];
  const currentLab = lab();
  const machineTargets = [];
  for (const { m, l } of allLabs()) {
    const offline = isLabOfflineState(l);
    const noTerm = capabilityUnavailable(l, 'terminals');
    const busy = creatingTerminal.has(l.id);
    const label = m.labs.length > 1 ? `${m.display_name} · ${l.display_name}` : m.display_name;
    let sub = '';
    if (offline) sub = '离线';
    else if (noTerm) sub = '无终端';
    else if (busy) sub = '创建中…';
    else if (l.id === currentLab?.id) sub = '当前';
    machineTargets.push({
      icon: 'terminal',
      label,
      sub,
      disabled: offline || noTerm || busy,
      action: () => createTerminal(l, { stackSlot: slotIndex }),
    });
  }
  if (machineTargets.length) {
    items.push({
      icon: 'plus',
      label: '新建远端终端',
      subHeader: '选择目标机器',
      children: machineTargets,
    });
  }

  const unopened = [];
  const otherWindows = [];
  for (const { m, l } of allLabs()) {
    if (isLabOfflineState(l)) continue;
    const { primary } = splitTerminalsForDisplay(l, terminals.get(l.id));
    for (const it of primary) {
      const tKey = docKeyTerminal(l, it.name);
      const loc = dock?.findDocLocation(tKey);
      if (loc && loc.slot === slotIndex) continue;
      const entry = {
        icon: 'terminal',
        label: terminalLabel(l.id, it.name),
        sub: loc ? `从窗口 ${loc.slot + 1} 移入` : m.display_name,
        action: () => {
          activePresetId = null;
          openTerminal(l, it.name, { stack: true, slot: slotIndex });
          renderPresets();
        },
      };
      if (loc) otherWindows.push(entry);
      else unopened.push(entry);
    }
  }
  const existing = [...unopened, ...otherWindows].slice(0, 12);
  if (existing.length) {
    if (items.length) items.push({ sep: true });
    items.push(...existing);
  }
  return items;
}

function updateWorkspaceChrome() {
  const currentLab = lab();
  const activePreset = activePresetId ? presets.get(activePresetId) : null;
  const curDesk = currentDesktop();
  const openCount = dock?.openWindowCount || 0;
  const openTabs = dock?.openTabCount || 0;

  $('#workspace-name').textContent = activePreset
    ? activePreset.name
    : currentLab
      ? labBadgeName(machines.get(currentLab.machine_id), currentLab)
      : '工作台';

  const deskTag = $('#current-desktop-tag');
  if (deskTag) deskTag.textContent = curDesk.name;

  const dot = $('#workspace-dot');
  if (dot) dot.dataset.status = currentLab?.status || (machines.size ? 'online' : 'offline');

  const countPill = $('#window-count-pill');
  countPill.hidden = openCount === 0;
  countPill.textContent = openTabs > openCount ? `${openCount} 个窗口 · ${openTabs} 页` : `${openCount} 个窗口`;

  const pinCount = dock?.pinnedCount || 0;
  const pinSummary = $('#pin-summary');
  pinSummary.hidden = pinCount === 0;
  pinSummary.textContent = `${pinCount} 已锁定`;

  const totalLabs = allLabs().length;
  $('#sb-summary').textContent = `${machines.size} 台机器 · ${totalLabs} 个实例`;
}

// ---- Dynamic Multi-Desktops & Static Snapshots Storage ----
function makeDesktopId() {
  return `desk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function sanitizeDesktopItem(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && validPart(raw.id) ? raw.id : `desk_${idx + 1}`;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : `桌面 ${idx + 1}`;
  return {
    id,
    name,
    layout: normalizeLayoutId(raw.layout || 'single'),
    active_pane: Number.isInteger(raw.active_pane) && raw.active_pane >= 0 && raw.active_pane < 6 ? raw.active_pane : 0,
    splits: raw.splits && typeof raw.splits === 'object' ? { ...raw.splits } : {},
    windows: Array.isArray(raw.windows) ? raw.windows : [],
  };
}

function persistLocalDesktops() {
  try {
    localStorage.setItem(DESKTOPS_STORAGE_KEY, JSON.stringify({ activeDesktopId, desktops }));
  } catch {}
}

function readLocalDesktops() {
  try {
    const parsed = JSON.parse(localStorage.getItem(DESKTOPS_STORAGE_KEY) || 'null');
    if (!parsed || !Array.isArray(parsed.desktops)) return null;
    const list = parsed.desktops.map(sanitizeDesktopItem).filter(Boolean);
    return list.length ? { activeDesktopId: parsed.activeDesktopId, desktops: list } : null;
  } catch {
    return null;
  }
}

function currentDesktop() {
  if (!desktops.length) {
    const exported = dock ? dock.exportPresetPayload() : { layout: 'single', splits: {}, windows: [] };
    desktops = [{
      id: 'desk_1',
      name: '桌面 1',
      layout: exported.layout,
      active_pane: dock?.activePane ?? 0,
      splits: exported.splits,
      windows: exported.windows,
    }];
    activeDesktopId = 'desk_1';
  }
  let found = desktops.find(d => d.id === activeDesktopId);
  if (!found) {
    found = desktops[0];
    activeDesktopId = found.id;
  }
  return found;
}

function syncCurrentDesktopFromDock() {
  if (!dock) return;
  const cur = currentDesktop();
  const exported = dock.exportPresetPayload();
  cur.layout = exported.layout;
  cur.active_pane = dock.activePane;
  cur.splits = exported.splits;
  cur.windows = exported.windows;
  persistLocalDesktops();
}

function nextDesktopName() {
  const used = new Set(desktops.map(d => d.name.trim()));
  for (let n = 1; n <= 99; n++) {
    const candidate = `桌面 ${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `桌面 ${desktops.length + 1}`;
}

function createNewDesktop({ clone = false } = {}) {
  syncCurrentDesktopFromDock();
  const base = clone && dock
    ? { ...dock.exportPresetPayload(), active_pane: dock.activePane }
    : { layout: 'single', active_pane: 0, splits: {}, windows: [] };
  const created = {
    id: makeDesktopId(),
    name: nextDesktopName(),
    layout: base.layout,
    active_pane: base.active_pane,
    splits: JSON.parse(JSON.stringify(base.splits || {})),
    windows: JSON.parse(JSON.stringify(base.windows || [])),
  };
  desktops.push(created);
  activeDesktopId = created.id;
  activePresetId = null;
  ensureDock().applyPreset(created, resolveLiveWindow, { animate: false });
  for (const { l } of allLabs()) {
    dock?.setLabOffline(l.id, isLabOfflineState(l));
  }
  renderPresets();
  renderSessions();
  updateWorkspaceChrome();
  saveTab();
  toast(clone ? `已复制并切换至「${created.name}」` : `已新建并切换至「${created.name}」`);
}

function switchDesktop(targetId) {
  const dest = desktops.find(d => d.id === targetId);
  if (!dest) return;
  if (dest.id === activeDesktopId) return;
  syncCurrentDesktopFromDock();
  activeDesktopId = dest.id;
  activePresetId = null;
  ensureDock().applyPreset(dest, resolveLiveWindow, { animate: false });
  const allTabs = presetTabsOf(dest);
  for (const t of allTabs) {
    if (t.kind === 'terminal') jlxOpenedTerminals.add(`${t.lab_id}:${t.target}`);
  }
  const firstOnlineHit = allTabs.map(t => findLab(t.lab_id)).find(h => h && !isLabUnavailableForRestore(h.lab));
  if (firstOnlineHit) setContextLab(firstOnlineHit.machine.id, firstOnlineHit.lab.id, false);
  for (const { l } of allLabs()) {
    dock?.setLabOffline(l.id, isLabOfflineState(l));
  }
  renderPresets();
  renderSessions();
  updateWorkspaceChrome();
  saveTab();
}

function purgeLabFromDesktops(removedLabId) {
  let changed = false;
  for (const d of desktops) {
    if (!Array.isArray(d.windows)) continue;
    const nextWins = [];
    for (const w of d.windows) {
      if (Array.isArray(w?.tabs)) {
        const kept = w.tabs.filter(t => t?.lab_id !== removedLabId);
        if (kept.length !== w.tabs.length) changed = true;
        if (kept.length > 0) {
          nextWins.push({ ...w, tabs: kept, active: Math.min(w.active || 0, kept.length - 1) });
        }
      } else if (w?.lab_id !== removedLabId) {
        nextWins.push(w);
      } else {
        changed = true;
      }
    }
    d.windows = nextWins;
  }
  if (changed) persistLocalDesktops();
}

function deleteDesktop(targetId) {
  if (desktops.length <= 1) return;
  const idx = desktops.findIndex(d => d.id === targetId);
  if (idx < 0) return;
  syncCurrentDesktopFromDock();
  const [removed] = desktops.splice(idx, 1);
  if (removed.id === activeDesktopId) {
    const next = desktops[Math.max(0, idx - 1)] || desktops[0];
    activeDesktopId = next.id;
    activePresetId = null;
    ensureDock().applyPreset(next, resolveLiveWindow, { animate: false });
  }
  persistLocalDesktops();
  for (const { l } of allLabs()) {
    dock?.setLabOffline(l.id, isLabOfflineState(l));
  }
  renderPresets();
  renderSessions();
  updateWorkspaceChrome();
  saveTab();
  toast(`已删除「${removed.name}」`);
}

function renameDesktop(d) {
  $('#alias-title').textContent = '重命名桌面';
  $('#alias-form').elements.display_name.required = true;
  aliasTarget = { kind: 'desktop', desktopId: d.id };
  $('#alias-form').elements.display_name.value = d.name;
  openDialog('alias');
}

function renameSnapshot(p) {
  $('#alias-title').textContent = '重命名桌面快照';
  $('#alias-form').elements.display_name.required = true;
  aliasTarget = { kind: 'preset', preset: p };
  $('#alias-form').elements.display_name.value = p.name;
  openDialog('alias');
}

// ---- Tab & Server Workspace Persistence ----
function buildServerWorkspacePayload(includeDesktops = serverSupportsDesktops) {
  if (!dock) return null;
  syncCurrentDesktopFromDock();
  const exported = dock.exportPresetPayload();
  const base = {
    layout: exported.layout,
    active_pane: dock.activePane,
    active_preset_id: activePresetId || null,
    splits: exported.splits,
    windows: exported.windows,
  };
  if (includeDesktops) {
    base.active_desktop_id = activeDesktopId || null;
    base.desktops = desktops;
  }
  return base;
}

function flushServerWorkspace(keepalive = false) {
  clearTimeout(workspaceSyncTimer);
  workspaceSyncTimer = 0;
  const payload = buildServerWorkspacePayload(serverSupportsDesktops);
  if (!payload) return;
  const body = JSON.stringify(payload);
  if (body === lastSyncedWsJson) return;
  lastSyncedWsJson = body;
  fetch('/api/v1/workspace', {
    method: 'PUT',
    cache: 'no-store',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body,
  }).then(res => {
    if (res.status === 422 && serverSupportsDesktops) {
      serverSupportsDesktops = false;
      lastSyncedWsJson = '';
      flushServerWorkspace(keepalive);
    }
  }).catch(() => {});
}

function saveTab() {
  if (booting || $('#shell').hidden) return;
  syncCurrentDesktopFromDock();
  const dirMap = {};
  for (const [id, entry] of directories) {
    if (entry?.path) dirMap[id] = entry.path;
  }
  const snapshotStr = JSON.stringify({
    machineId,
    labId,
    activePresetId,
    activeDesktopId,
    inspectorOpen,
    board,
    dock: dock?.snapshot() || null,
    directories: dirMap,
  });
  try { sessionStorage.setItem(TAB_STORAGE_KEY, snapshotStr); } catch {}
  try { localStorage.setItem(LAST_WORKSPACE_KEY, snapshotStr); } catch {}

  clearTimeout(workspaceSyncTimer);
  workspaceSyncTimer = setTimeout(() => flushServerWorkspace(false), 260);
}
window.addEventListener('pagehide', () => {
  saveTab();
  flushServerWorkspace(true);
});

// ---- Toolbar Dropdown Popovers: Static Snapshots (桌面快照) & Dynamic Desktops (新建桌面) ----
function presetTabsOf(p) {
  return (p?.windows || []).flatMap(w => (Array.isArray(w?.tabs) && w.tabs.length ? w.tabs : [w]));
}

function layoutBadgeOf(entry) {
  const winCount = (entry?.windows || []).length;
  if (!winCount) return entry?.layout && entry.layout !== 'single' ? '空布局' : '空';
  const allTabs = presetTabsOf(entry);
  const tabCount = allTabs.length;
  const machineSet = new Set(allTabs.map(t => findLab(t.lab_id)?.machine.id || t.lab_id).filter(Boolean));
  const parts = [];
  if (machineSet.size > 1) parts.push(`${machineSet.size}机`);
  parts.push(`${winCount}窗`);
  if (tabCount > winCount) parts.push(`${tabCount}页`);
  return parts.join('·');
}

function closeToolbarPopovers() {
  for (const [btnId, popId] of [['#snapshot-menu-btn', '#snapshot-popover'], ['#desktop-menu-btn', '#desktop-popover']]) {
    const btn = $(btnId), pop = $(popId);
    if (pop) pop.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
}

function toggleToolbarPopover(which) {
  hideAppContextMenu();
  const isSnap = which === 'snapshot';
  const targetPop = $(isSnap ? '#snapshot-popover' : '#desktop-popover');
  const targetBtn = $(isSnap ? '#snapshot-menu-btn' : '#desktop-menu-btn');
  const otherPop = $(isSnap ? '#desktop-popover' : '#snapshot-popover');
  const otherBtn = $(isSnap ? '#desktop-menu-btn' : '#snapshot-menu-btn');
  if (!targetPop || !targetBtn) return;
  const willOpen = targetPop.hidden;
  if (otherPop) otherPop.hidden = true;
  if (otherBtn) otherBtn.setAttribute('aria-expanded', 'false');
  if (willOpen) {
    syncCurrentDesktopFromDock();
    renderPresets();
    targetPop.hidden = false;
    targetBtn.setAttribute('aria-expanded', 'true');
  } else {
    targetPop.hidden = true;
    targetBtn.setAttribute('aria-expanded', 'false');
  }
}

function renderSnapshotPopover() {
  const pop = $('#snapshot-popover');
  if (!pop) return;
  pop.replaceChildren();
  const canSave = (dock?.openWindowCount || 0) > 0;

  const saveAction = button('tb-pop-action', '', '保存当前桌面为新快照', () => {
    closeToolbarPopovers();
    openSavePresetDialog();
  });
  saveAction.id = 'save-snapshot-action';
  saveAction.disabled = !canSave;
  saveAction.append(svgSpan('', SVG.plus), element('span', '', '保存当前为新快照…'));
  pop.append(
    element('div', 'tb-pop-head', '静态快照存档 · 点击一键回到该布局'),
    saveAction,
    element('hr', 'tb-pop-sep'),
  );

  if (!presets.size) {
    pop.append(element('div', 'tb-pop-empty', '暂无快照。排好窗口后点击上方保存，即可随时一键回到该布局。'));
    return;
  }

  const list = element('div', 'tb-pop-list');
  for (const p of presets.values()) {
    const row = element('div', `tb-pop-row${p.id === activePresetId ? ' is-current' : ''}`);
    const main = button('tb-pop-main', '', `恢复桌面快照 ${p.name}`, () => {
      closeToolbarPopovers();
      activatePreset(p);
    });
    main.append(
      svgSpan('tb-pop-ico', SVG.preset),
      element('span', 'tb-pop-name', p.name),
      element('span', 'tb-pop-badge', layoutBadgeOf(p)),
    );

    const acts = element('span', 'tb-pop-acts');
    const overwriteBtn = button('tb-pop-act', '', `用当前布局覆盖快照 ${p.name}`, async e => {
      e.stopPropagation();
      if (!canSave) return;
      const payload = ensureDock().exportPresetPayload();
      const updated = await api(`/api/v1/presets/${encodeURIComponent(p.id)}`, 'PATCH', payload);
      presets.set(updated.id, updated);
      activePresetId = updated.id;
      renderPresets();
      updateWorkspaceChrome();
      toast(`已更新快照「${p.name}」`);
    });
    overwriteBtn.disabled = !canSave;
    overwriteBtn.title = '覆盖更新此快照';
    overwriteBtn.innerHTML = SVG.refresh;

    const editBtn = button('tb-pop-act', '', `重命名快照 ${p.name}`, e => {
      e.stopPropagation();
      closeToolbarPopovers();
      renameSnapshot(p);
    });
    editBtn.title = '重命名';
    editBtn.innerHTML = SVG.edit;

    const delBtn = button('tb-pop-act danger', '', `删除快照 ${p.name}`, e => {
      e.stopPropagation();
      closeToolbarPopovers();
      promptDeletePreset(p);
    });
    delBtn.title = '删除快照';
    delBtn.innerHTML = SVG.trash;

    acts.append(overwriteBtn, editBtn, delBtn);
    row.append(main, acts);
    list.append(row);
  }
  pop.append(list);
}

function renderDesktopPopover() {
  const pop = $('#desktop-popover');
  if (!pop) return;
  pop.replaceChildren();
  currentDesktop();

  const newBtn = button('tb-pop-action', '', '新建空白桌面', () => {
    closeToolbarPopovers();
    createNewDesktop({ clone: false });
  });
  newBtn.id = 'new-desktop-action';
  newBtn.append(svgSpan('', SVG.plus), element('span', '', '新建空白桌面'));

  const hasContent = (dock?.openWindowCount || 0) > 0 || (dock?._count || 1) > 1;
  const cloneBtn = button('tb-pop-action', '', '复制当前桌面为新桌面', () => {
    closeToolbarPopovers();
    createNewDesktop({ clone: true });
  });
  cloneBtn.id = 'clone-desktop-action';
  cloneBtn.disabled = !hasContent;
  cloneBtn.append(svgSpan('', SVG.copy), element('span', '', '复制当前为新桌面'));

  pop.append(
    element('div', 'tb-pop-head', '动态工作桌面 · 修改自动实时保存'),
    newBtn,
    cloneBtn,
    element('hr', 'tb-pop-sep'),
  );

  const list = element('div', 'tb-pop-list');
  for (const d of desktops) {
    const isCur = d.id === activeDesktopId;
    const liveView = isCur && dock ? { ...d, ...dock.exportPresetPayload() } : d;
    const row = element('div', `tb-pop-row${isCur ? ' is-current' : ''}`);
    const main = button('tb-pop-main', '', `切换至 ${d.name}`, () => {
      closeToolbarPopovers();
      switchDesktop(d.id);
    });
    main.append(
      element('span', 'tb-desk-dot'),
      element('span', 'tb-pop-name', d.name),
      element('span', 'tb-pop-badge', layoutBadgeOf(liveView)),
    );

    const acts = element('span', 'tb-pop-acts');
    const editBtn = button('tb-pop-act', '', `重命名 ${d.name}`, e => {
      e.stopPropagation();
      closeToolbarPopovers();
      renameDesktop(d);
    });
    editBtn.title = '重命名';
    editBtn.innerHTML = SVG.edit;
    acts.append(editBtn);

    if (desktops.length > 1) {
      const delBtn = button('tb-pop-act danger', '', `删除 ${d.name}`, e => {
        e.stopPropagation();
        deleteDesktop(d.id);
      });
      delBtn.title = '删除桌面';
      delBtn.innerHTML = SVG.trash;
      acts.append(delBtn);
    }

    row.append(main, acts);
    list.append(row);
  }
  pop.append(list);
}

function renderPresets() {
  renderSnapshotPopover();
  renderDesktopPopover();
}

function activatePreset(p) {
  ensureDock().applyPreset(p, resolvePresetWindow, { animate: false });
  activePresetId = p.id;
  const allTabs = presetTabsOf(p);
  for (const t of allTabs) {
    if (t.kind === 'terminal') jlxOpenedTerminals.add(`${t.lab_id}:${t.target}`);
  }
  const firstOnlineHit = allTabs.map(t => findLab(t.lab_id)).find(h => h && !isLabUnavailableForRestore(h.lab));
  if (firstOnlineHit) setContextLab(firstOnlineHit.machine.id, firstOnlineHit.lab.id, true);
  syncCurrentDesktopFromDock();
  for (const { l } of allLabs()) {
    if (l.status === 'offline') dock?.setLabOffline(l.id, true);
    else if (l.status === 'online' && !terminals.get(l.id)?.error) dock?.setLabOffline(l.id, false);
  }
  renderPresets();
  renderSessions();
  updateWorkspaceChrome();
  closeDrawers();
  saveTab();
  toast(`已加载快照「${p.name}」`);
}

function openSavePresetDialog() {
  if (!dock || !dock.openWindowCount) return;
  const payload = dock.exportPresetPayload();
  const layoutLabel = SNAP_LAYOUTS.find(l => l.id === payload.layout)?.label || payload.layout;
  const machineNames = new Set();
  let totalTabs = 0;
  const itemsDesc = payload.windows.map((w, idx) => {
    const tabs = Array.isArray(w.tabs) && w.tabs.length ? w.tabs : [w];
    totalTabs += tabs.length;
    const names = tabs.map(t => {
      const hit = findLab(t.lab_id);
      if (hit) machineNames.add(hit.machine.display_name);
      return t.kind === 'terminal' ? terminalLabel(t.lab_id, t.target) : (t.target.split('/').pop() || hit?.lab.display_name || '');
    });
    return tabs.length > 1 ? `窗口${idx + 1}[${names.join(', ')}]` : names[0];
  });

  const preview = $('#preset-preview');
  const countDesc = totalTabs > payload.windows.length
    ? `${payload.windows.length} 个窗口（共 ${totalTabs} 页）`
    : `${payload.windows.length} 个窗口`;
  preview.replaceChildren(
    element('strong', '', `${machineNames.size} 台机器 · ${countDesc} · ${layoutLabel}`),
    element('span', '', itemsDesc.join('  /  ')),
  );

  const currentPreset = activePresetId ? presets.get(activePresetId) : null;
  const input = $('#preset-form').elements.preset_name;
  input.value = currentPreset ? currentPreset.name : '';
  openDialog('preset');
}

async function savePresetFromDialog(form) {
  const name = form.elements.preset_name.value.trim();
  if (!name) throw new Error('请输入快照名称');
  const payload = ensureDock().exportPresetPayload();
  if (!payload.windows.length) throw new Error('当前没有可保存的窗口');

  const existing = Array.from(presets.values()).find(p => p.name === name);
  let saved;
  if (existing) {
    saved = await api(`/api/v1/presets/${encodeURIComponent(existing.id)}`, 'PATCH', { name, ...payload });
  } else {
    saved = await api('/api/v1/presets', 'POST', { name, ...payload });
  }
  presets.set(saved.id, saved);
  activePresetId = saved.id;
  renderPresets();
  updateWorkspaceChrome();
  saveTab();
  toast(`已保存桌面快照「${saved.name}」`);
}

function promptDeletePreset(p) {
  openConfirmDialog({
    title: `删除桌面快照「${p.name}」`,
    body: `确定删除静态快照「${p.name}」？当前桌面已打开的终端不受影响。`,
    submitLabel: '删除快照',
    onConfirm: async () => {
      await api(`/api/v1/presets/${encodeURIComponent(p.id)}`, 'DELETE');
      presets.delete(p.id);
      if (activePresetId === p.id) activePresetId = null;
      renderPresets();
      updateWorkspaceChrome();
      saveTab();
      toast(`已删除快照「${p.name}」`);
    },
  });
}

// ---- Unified Sidebar: All Machines & Active Terminals ----
function splitTerminalsForDisplay(l, cache) {
  const items = sortTerminalItems(l.id, cache?.items || []);
  if (!items.length) return { primary: [], background: [], folded: [] };
  const foldedSet = getFoldedTerminalSet(l.id);
  const folded = items.filter(it => foldedSet.has(it.name));
  const visible = foldedSet.size ? items.filter(it => !foldedSet.has(it.name)) : items;
  if (!visible.length) return { primary: [], background: [], folded };
  const isUsedInJlx = name =>
    jlxOpenedTerminals.has(`${l.id}:${name}`) || Boolean(dock?.isDocOpen(docKeyTerminal(l, name))) || Boolean(getTermAlias(l.id, name));

  if (cache.hasWorkspace) {
    const primary = visible.filter(it => it.open_in_lab || isUsedInJlx(it.name));
    const background = visible.filter(it => !it.open_in_lab && !isUsedInJlx(it.name));
    if (primary.length > 0) return { primary, background, folded };
  }
  if (visible.length > 20) {
    const pinned = new Set(getTerminalOrder(l.id));
    const keep = new Set(visible.slice(0, 15).map(i => i.name));
    for (const it of visible) if (isUsedInJlx(it.name) || pinned.has(it.name)) keep.add(it.name);
    return {
      primary: visible.filter(it => keep.has(it.name)),
      background: visible.filter(it => !keep.has(it.name)),
      folded,
    };
  }
  return { primary: visible, background: [], folded };
}

async function saveTerminalOrder(l, orderedNames) {
  const seen = new Set();
  const cleaned = [];
  for (const name of orderedNames) {
    const s = String(name || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      cleaned.push(s);
    }
  }
  terminalOrders.set(l.id, cleaned);
  l.terminal_order = cleaned;
  const cache = terminals.get(l.id);
  if (Array.isArray(cache?.items)) {
    cache.items = sortTerminalItems(l.id, cache.items);
    l.cached_terminals = cache.items.slice(0, 100);
  } else if (Array.isArray(l.cached_terminals)) {
    l.cached_terminals = sortTerminalItems(l.id, l.cached_terminals);
  }
  setPendingTerminalOrder(l.id, cleaned);
  renderSessions();
  dock?.refreshEmptyPanes();
  try {
    await api(resource(l.id, 'terminals/order'), 'PUT', { names: cleaned });
    setPendingTerminalOrder(l.id, null);
  } catch {
    // Keep pending order in localStorage if backend is temporarily unreachable
  }
}

function startTerminalReorderDrag(event, l, targetName, container, { reorderGroup = 'primary', immediateEvent = null } = {}) {
  if (!immediateEvent && (event.button !== 0 || !event.isPrimary)) return;
  if (!container) return;
  const rows = Array.from(container.querySelectorAll(`.session-row[data-reorder-group="${reorderGroup}"]`));
  const srcIdx = rows.findIndex(node => node.dataset.termName === targetName);
  if (srcIdx < 0 || rows.length < 2) return;

  const startX = event.clientX;
  const startY = event.clientY;
  const otherIndices = [];
  for (let i = 0; i < rows.length; i++) {
    if (i !== srcIdx) otherIndices.push(i);
  }

  let geom = null;
  let dragging = false;
  let destPos = srcIdx;
  let ghost = null;
  let dropSlot = null;
  let scrollFrame = 0;
  let lastClientY = immediateEvent ? immediateEvent.clientY : startY;

  const measureGeometry = () => {
    const boxRect = container.getBoundingClientRect();
    const rects = rows.map(node => node.getBoundingClientRect());
    const tops = rects.map(r => r.top - boxRect.top);
    const heights = rects.map(r => r.height);
    const gap = rows.length > 1
      ? Math.max(0, tops[1] - (tops[0] + heights[0]))
      : 2;
    return { tops, heights, gap, dragH: heights[srcIdx] };
  };

  const slotTopForDest = rank => {
    let y = geom.tops[0];
    for (let k = 0; k < rank; k++) {
      y += geom.heights[otherIndices[k]] + geom.gap;
    }
    return y;
  };

  const applyDisplacement = clientY => {
    if (!geom) return;
    const boxRect = container.getBoundingClientRect();
    const pointerY = clientY - boxRect.top;

    let slotTop = slotTopForDest(destPos);
    while (destPos > 0) {
      const aboveIdx = otherIndices[destPos - 1];
      const aboveMid = slotTop - geom.gap - geom.heights[aboveIdx] * 0.5;
      if (pointerY < aboveMid) {
        destPos--;
        slotTop = slotTopForDest(destPos);
      } else {
        break;
      }
    }
    while (destPos < rows.length - 1) {
      const belowIdx = otherIndices[destPos];
      const belowMid = slotTop + geom.dragH + geom.gap + geom.heights[belowIdx] * 0.5;
      if (pointerY > belowMid) {
        destPos++;
        slotTop = slotTopForDest(destPos);
      } else {
        break;
      }
    }

    let yCursor = geom.tops[0];
    for (let k = 0; k < otherIndices.length; k++) {
      if (k === destPos) yCursor += geom.dragH + geom.gap;
      const idx = otherIndices[k];
      const dy = Math.round(yCursor - geom.tops[idx]);
      rows[idx].style.transform = dy ? `translate3d(0, ${dy}px, 0)` : '';
      yCursor += geom.heights[idx] + geom.gap;
    }

    if (dropSlot) {
      dropSlot.style.height = `${Math.max(28, Math.round(geom.dragH))}px`;
      dropSlot.style.transform = `translate3d(0, ${Math.round(slotTop)}px, 0)`;
      const badge = dropSlot.firstElementChild;
      if (badge) badge.textContent = `第 ${destPos + 1} 位`;
    }
    if (ghost) {
      const sub = ghost.querySelector('.jld-ghost-sub');
      if (sub) sub.textContent = `第 ${destPos + 1} / ${rows.length} 位`;
    }
  };

  const stepAutoScroll = () => {
    scrollFrame = 0;
    if (!dragging) return;
    const scroller = $('#sidebar-scroll');
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const edge = 36;
      let delta = 0;
      if (lastClientY < r.top + edge) delta = -Math.ceil(((r.top + edge - lastClientY) / edge) * 9);
      else if (lastClientY > r.bottom - edge) delta = Math.ceil(((lastClientY - (r.bottom - edge)) / edge) * 9);
      if (delta !== 0) {
        const prev = scroller.scrollTop;
        scroller.scrollTop += delta;
        if (scroller.scrollTop !== prev) {
          applyDisplacement(lastClientY);
          scrollFrame = requestAnimationFrame(stepAutoScroll);
        }
      }
    }
  };

  const begin = e => {
    dragging = true;
    container.style.position = 'relative';
    geom = measureGeometry();
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'default';
    container.classList.add('is-reordering-terms');
    rows[srcIdx].classList.add('is-dragging');

    dropSlot = element('div', 'term-drop-slot');
    dropSlot.style.transition = 'none';
    dropSlot.style.height = `${Math.max(28, Math.round(geom.dragH))}px`;
    dropSlot.style.transform = `translate3d(0, ${Math.round(geom.tops[srcIdx])}px, 0)`;
    dropSlot.append(element('span', 'term-drop-badge', `第 ${srcIdx + 1} 位`));
    container.append(dropSlot);

    ghost = element('div', 'jld-drag-ghost');
    ghost.append(
      svgSpan('jld-ghost-ico', SVG.terminal),
      element('span', 'jld-ghost-title', terminalLabel(l.id, targetName)),
      element('span', 'jld-ghost-sub', `第 ${srcIdx + 1} / ${rows.length} 位`),
    );
    document.body.append(ghost);

    lastClientY = e.clientY;
    ghost.style.transform = `translate3d(${e.clientX + 12}px, ${e.clientY - 16}px, 0)`;
    applyDisplacement(e.clientY);
    void dropSlot.offsetHeight;
    dropSlot.style.transition = '';
    if (!scrollFrame) scrollFrame = requestAnimationFrame(stepAutoScroll);
  };

  const onMove = e => {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!dragging) {
      if (Math.hypot(dx, dy) < 6) return;
      begin(e);
      return;
    }
    lastClientY = e.clientY;
    ghost.style.transform = `translate3d(${e.clientX + 12}px, ${e.clientY - 16}px, 0)`;
    applyDisplacement(e.clientY);
    if (!scrollFrame) scrollFrame = requestAnimationFrame(stepAutoScroll);
  };

  const finish = cancelled => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey);
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;

    if (!dragging) return;
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    container.classList.remove('is-reordering-terms');
    rows[srcIdx].classList.remove('is-dragging');
    for (const node of rows) node.style.transform = '';
    dropSlot?.remove();
    ghost?.remove();

    const suppressClick = ev => {
      ev.preventDefault();
      ev.stopPropagation();
      window.removeEventListener('click', suppressClick, true);
    };
    window.addEventListener('click', suppressClick, true);
    setTimeout(() => window.removeEventListener('click', suppressClick, true), 60);

    if (!cancelled && destPos !== srcIdx) {
      const groupNames = rows.map(node => node.dataset.termName);
      const [moved] = groupNames.splice(srcIdx, 1);
      groupNames.splice(destPos, 0, moved);
      const groupSet = new Set(groupNames);
      const currentAll = sortTerminalItems(l.id, (terminals.get(l.id)?.items || l.cached_terminals || [])).map(it => it.name);
      const otherNames = currentAll.filter(n => !groupSet.has(n));
      const fullOrder = reorderGroup === 'background' || reorderGroup === 'folded'
        ? [...otherNames, ...groupNames]
        : [...groupNames, ...otherNames];
      void saveTerminalOrder(l, fullOrder);
    }
  };

  const onUp = () => finish(false);
  const onCancel = () => finish(true);
  const onKey = e => {
    if (e.key === 'Escape' && dragging) {
      e.preventDefault();
      finish(true);
    }
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey);

  if (immediateEvent) begin(immediateEvent);
}

function makeTerminalRow(m, l, item, activeKey, { offline = false, reorderGroup = 'primary', reorderable = false, folded = false } = {}) {
  const { name } = item;
  const tKey = docKeyTerminal(l, name);
  const isOpen = dock?.isDocOpen(tKey) || false;
  const isFocused = activeKey === tKey;
  const alias = getTermAlias(l.id, name);
  const rowOffline = offline || isLabOfflineState(l);

  const row = element('div', `session-row${isOpen ? ' is-open' : ''}${isFocused ? ' is-focused' : ''}${rowOffline ? ' is-offline' : ''}`);
  row.dataset.termName = name;
  row.dataset.labId = l.id;
  row.dataset.reorderGroup = reorderGroup;

  if (reorderable) {
    const grip = svgSpan('term-grip', SVG.grip);
    grip.title = '上下拖动调整终端顺序';
    grip.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      startTerminalReorderDrag(e, l, name, row.parentElement, { reorderGroup });
    });
    row.append(grip);
  }

  const entry = button('session', '', `打开 ${l.display_name} 的终端 ${name}`, e => {
    activePresetId = null;
    setContextLab(m.id, l.id, true);
    openTerminal(l, name, e.shiftKey ? { newWindow: true } : {});
    renderPresets();
    if (matchMedia('(max-width: 680px)').matches) closeDrawers();
  });
  entry.title = rowOffline
    ? `${alias ? `${alias} · ` : ''}终端 ${name}（机器已断连 · 点击在右侧查看，重连机器后自动恢复）`
    : `${alias ? `${alias} · ` : ''}终端 ${name}（点击堆叠至当前窗口，上下拖动排序，向右拖入右侧分屏）`;
  entry.dataset.draggable = 'true';
  entry.setAttribute('aria-current', String(isFocused));

  const marked = isTerminalMarked(l.id, name);
  const symbol = svgSpan(`session-symbol is-markable${marked ? ' is-marked' : ''}`, SVG.terminal);
  symbol.title = marked ? '取消橙色标记' : '标为橙色';
  symbol.addEventListener('pointerdown', e => {
    e.preventDefault();
    e.stopPropagation();
  });
  symbol.addEventListener('mousedown', e => {
    e.preventDefault();
    e.stopPropagation();
  });
  symbol.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const nextMarked = !isTerminalMarked(l.id, name);
    setTerminalMarked(l.id, name, nextMarked);
    symbol.classList.toggle('is-marked', nextMarked);
    symbol.title = nextMarked ? '取消橙色标记' : '标为橙色';
  });

  entry.append(
    element('span', 'row-name', alias ? alias : `终端 ${name}`),
  );

  const meta = element('span', 'session-meta');
  if (isOpen) {
    const openDot = element('span', `open-win-dot${rowOffline ? ' is-offline' : ''}`);
    openDot.title = rowOffline ? '已在窗口中打开（当前机器已断连）' : '已在窗口中打开（点击定位）';
    meta.append(openDot);
  }
  entry.append(meta);

  entry.addEventListener('pointerdown', e => {
    if (matchMedia('(pointer: coarse)').matches || e.button !== 0 || !e.isPrimary) return;
    if (!reorderable) {
      ensureDock().startExternalDrag(e, terminalDoc(l, name, m));
      return;
    }
    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;
    const cleanup = () => {
      window.removeEventListener('pointermove', onDecideMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
    };
    const onDecideMove = mv => {
      if (mv.pointerId !== pointerId) return;
      const dx = mv.clientX - startX;
      const dy = mv.clientY - startY;
      if (Math.hypot(dx, dy) < 6) return;
      cleanup();
      const sbRect = $('#sidebar')?.getBoundingClientRect();
      const verticalInSidebar = Math.abs(dy) > Math.abs(dx) * 1.1 && (!sbRect || mv.clientX <= sbRect.right + 16);
      if (verticalInSidebar) {
        startTerminalReorderDrag(e, l, name, row.parentElement, { reorderGroup, immediateEvent: mv });
      } else {
        ensureDock().startExternalDrag(mv, terminalDoc(l, name, m), { owner: entry, immediate: true });
      }
    };
    window.addEventListener('pointermove', onDecideMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  });

  const renameBtn = button('session-rename', '', `重命名终端 ${name}`, e => {
    e.stopPropagation();
    renameTerminal(l, name);
  });
  renameBtn.title = '重命名';
  renameBtn.innerHTML = SVG.edit;

  const foldBtn = button('session-fold', '', folded ? `取消折叠终端 ${name}` : `折叠终端 ${name}`, e => {
    e.stopPropagation();
    setTerminalFolded(l.id, name, !folded);
    renderSessions();
    toast(folded ? `已取消折叠终端 ${name}` : `已折叠终端 ${name}`);
  });
  foldBtn.title = folded ? '取消折叠' : '折叠隐藏';
  foldBtn.innerHTML = folded ? SVG.eyeOff : SVG.eye;
  row.append(symbol, entry, renameBtn, foldBtn);

  if (!rowOffline) {
    const trashBtn = button('session-trash', '', `销毁远端终端 ${name}`, e => {
      e.stopPropagation();
      promptKillTerminal(l, name);
    });
    trashBtn.title = '销毁终端';
    trashBtn.innerHTML = SVG.trash;
    row.append(trashBtn);
  }

  row.addEventListener('contextmenu', e => {
    e.preventDefault();
    showTerminalContextMenu(e.clientX, e.clientY, m, l, name);
  });
  return row;
}

function reorderMachinesMap(orderedIds) {
  const snapshot = new Map(machines);
  machines.clear();
  for (const id of orderedIds) {
    if (snapshot.has(id)) {
      machines.set(id, snapshot.get(id));
      snapshot.delete(id);
    }
  }
  for (const [id, item] of snapshot) machines.set(id, item);
}

async function saveMachineOrder(orderedIds) {
  reorderMachinesMap(orderedIds);
  writeUiPrefs({ machineOrderPending: orderedIds });
  renderSessions();
  dock?.refreshEmptyPanes();
  try {
    await api('/api/v1/machines/order', 'PUT', { machine_ids: orderedIds });
    writeUiPrefs({ machineOrderPending: null });
  } catch {
    // Keep machineOrderPending in localStorage if backend hasn't been restarted yet
  }
}

function startMachineReorderDrag(event, targetMachineId) {
  if (event.button !== 0 || machines.size < 2) return;
  const list = $('#session-list');
  const blocks = Array.from(list.querySelectorAll('.machine-block'));
  const srcIdx = blocks.findIndex(node => node.dataset.machineId === targetMachineId);
  if (srcIdx < 0 || blocks.length < 2) return;

  const m = machines.get(targetMachineId);
  const startX = event.clientX;
  const startY = event.clientY;
  const otherIndices = [];
  for (let i = 0; i < blocks.length; i++) {
    if (i !== srcIdx) otherIndices.push(i);
  }

  let geom = null;
  let dragging = false;
  let destPos = srcIdx;
  let ghost = null;
  let dropSlot = null;
  let scrollFrame = 0;
  let lastClientY = startY;

  const measureGeometry = () => {
    const listRect = list.getBoundingClientRect();
    const rects = blocks.map(node => node.getBoundingClientRect());
    const tops = rects.map(r => r.top - listRect.top);
    const heights = rects.map(r => r.height);
    const gap = blocks.length > 1
      ? Math.max(0, tops[1] - (tops[0] + heights[0]))
      : 10;
    return { tops, heights, gap, dragH: heights[srcIdx] };
  };

  const slotTopForDest = rank => {
    let y = geom.tops[0];
    for (let k = 0; k < rank; k++) {
      y += geom.heights[otherIndices[k]] + geom.gap;
    }
    return y;
  };

  const applyDisplacement = clientY => {
    if (!geom) return;
    const listRect = list.getBoundingClientRect();
    const pointerY = clientY - listRect.top;

    let slotTop = slotTopForDest(destPos);
    while (destPos > 0) {
      const aboveIdx = otherIndices[destPos - 1];
      const aboveMid = slotTop - geom.gap - geom.heights[aboveIdx] * 0.5;
      if (pointerY < aboveMid) {
        destPos--;
        slotTop = slotTopForDest(destPos);
      } else {
        break;
      }
    }
    while (destPos < blocks.length - 1) {
      const belowIdx = otherIndices[destPos];
      const belowMid = slotTop + geom.dragH + geom.gap + geom.heights[belowIdx] * 0.5;
      if (pointerY > belowMid) {
        destPos++;
        slotTop = slotTopForDest(destPos);
      } else {
        break;
      }
    }

    let yCursor = geom.tops[0];
    for (let k = 0; k < otherIndices.length; k++) {
      if (k === destPos) yCursor += geom.dragH + geom.gap;
      const idx = otherIndices[k];
      const dy = Math.round(yCursor - geom.tops[idx]);
      blocks[idx].style.transform = dy ? `translate3d(0, ${dy}px, 0)` : '';
      yCursor += geom.heights[idx] + geom.gap;
    }

    if (dropSlot) {
      dropSlot.style.height = `${Math.max(30, Math.round(geom.dragH))}px`;
      dropSlot.style.transform = `translate3d(0, ${Math.round(slotTop)}px, 0)`;
      const badge = dropSlot.firstElementChild;
      if (badge) badge.textContent = `第 ${destPos + 1} 位`;
    }
    if (ghost) {
      const sub = ghost.querySelector('.jld-ghost-sub');
      if (sub) sub.textContent = `第 ${destPos + 1} / ${blocks.length} 位`;
    }
  };

  const stepAutoScroll = () => {
    scrollFrame = 0;
    if (!dragging) return;
    const scroller = $('#sidebar-scroll');
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const edge = 36;
      let delta = 0;
      if (lastClientY < r.top + edge) delta = -Math.ceil(((r.top + edge - lastClientY) / edge) * 9);
      else if (lastClientY > r.bottom - edge) delta = Math.ceil(((lastClientY - (r.bottom - edge)) / edge) * 9);
      if (delta !== 0) {
        const prev = scroller.scrollTop;
        scroller.scrollTop += delta;
        if (scroller.scrollTop !== prev) {
          applyDisplacement(lastClientY);
          scrollFrame = requestAnimationFrame(stepAutoScroll);
        }
      }
    }
  };

  const onMove = e => {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    let justStarted = false;
    if (!dragging) {
      if (Math.hypot(dx, dy) < 6) return;
      dragging = true;
      justStarted = true;
      list.style.position = 'relative';
      geom = measureGeometry();
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'default';
      list.classList.add('is-reordering-machines');
      blocks[srcIdx].classList.add('is-dragging');

      dropSlot = element('div', 'machine-drop-slot');
      dropSlot.style.transition = 'none';
      dropSlot.style.height = `${Math.max(30, Math.round(geom.dragH))}px`;
      dropSlot.style.transform = `translate3d(0, ${Math.round(geom.tops[srcIdx])}px, 0)`;
      dropSlot.append(element('span', 'machine-drop-badge', `第 ${srcIdx + 1} 位`));
      list.append(dropSlot);

      ghost = element('div', 'jld-drag-ghost');
      ghost.append(
        svgSpan('jld-ghost-ico', SVG.grip),
        element('span', 'jld-ghost-title', m?.display_name || '机器'),
        element('span', 'jld-ghost-sub', `第 ${srcIdx + 1} / ${blocks.length} 位`),
      );
      document.body.append(ghost);
    }

    lastClientY = e.clientY;
    ghost.style.transform = `translate3d(${e.clientX + 12}px, ${e.clientY - 16}px, 0)`;
    applyDisplacement(e.clientY);
    if (justStarted && dropSlot) {
      void dropSlot.offsetHeight;
      dropSlot.style.transition = '';
    }
    if (!scrollFrame) scrollFrame = requestAnimationFrame(stepAutoScroll);
  };

  const finish = cancelled => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey);
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;

    if (!dragging) return;
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    list.classList.remove('is-reordering-machines');
    blocks[srcIdx].classList.remove('is-dragging');
    for (const node of blocks) node.style.transform = '';
    dropSlot?.remove();
    ghost?.remove();

    const suppressClick = ev => {
      ev.preventDefault();
      ev.stopPropagation();
      window.removeEventListener('click', suppressClick, true);
    };
    window.addEventListener('click', suppressClick, true);
    setTimeout(() => window.removeEventListener('click', suppressClick, true), 60);

    if (!cancelled && destPos !== srcIdx) {
      const ids = blocks.map(node => node.dataset.machineId);
      const [moved] = ids.splice(srcIdx, 1);
      ids.splice(destPos, 0, moved);
      void saveMachineOrder(ids);
    }
  };

  const onUp = () => finish(false);
  const onCancel = () => finish(true);
  const onKey = e => {
    if (e.key === 'Escape' && dragging) {
      e.preventDefault();
      finish(true);
    }
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey);
}

function attachMachineDragTrigger(gripNode, nameNode, m) {
  if (machines.size < 2) {
    gripNode.hidden = true;
    return;
  }
  gripNode.addEventListener('pointerdown', e => {
    e.preventDefault();
    startMachineReorderDrag(e, m.id);
  });
  nameNode.addEventListener('pointerdown', e => {
    if (matchMedia('(pointer: coarse)').matches) return;
    startMachineReorderDrag(e, m.id);
  });
}

function appendFoldedTerminals(children, m, l, folded, activeKey, { offline = false } = {}) {
  const cleaning = offline ? null : cleaningFoldedTerminals.get(l.id);
  if (!folded.length && !cleaning) return;
  const foldedOpen = expandedFoldedTerminals.has(l.id);
  const foldHead = element('div', 'folded-term-bar');
  const foldToggle = button(
    'folded-term-toggle',
    cleaning
      ? `正在清理折叠终端 (${cleaning.done}/${cleaning.total})…`
      : `${foldedOpen ? '▾' : '▸'} ${folded.length} 个折叠终端`,
    `展开或收起 ${folded.length} 个折叠终端`,
    () => {
      if (cleaning) return;
      if (foldedOpen) expandedFoldedTerminals.delete(l.id);
      else expandedFoldedTerminals.add(l.id);
      renderSessions();
    },
  );
  foldToggle.disabled = Boolean(cleaning);
  foldHead.append(foldToggle);
  if (!cleaning && !offline && folded.length > 0) {
    foldHead.append(button(
      'folded-term-clean',
      '批量清理',
      `批量结束这 ${folded.length} 个已折叠终端`,
      e => {
        e.stopPropagation();
        promptBatchCleanFoldedTerminals(l, folded);
      },
    ));
  }
  children.append(foldHead);
  if (foldedOpen && !cleaning) {
    for (const item of folded) {
      children.append(makeTerminalRow(m, l, item, activeKey, {
        offline,
        reorderGroup: 'folded',
        reorderable: folded.length >= 2,
        folded: true,
      }));
    }
  }
}

function renderSessions() {
  const list = $('#session-list');
  list.replaceChildren();
  const activeKey = dock?.activeKey;

  if (!machines.size) {
    list.append(message('点击上方「接入机器 / JupyterLab」粘贴链接即可开始。'));
    return;
  }

  for (const m of machines.values()) {
    const mBlock = element('div', 'machine-block');
    mBlock.dataset.machineId = m.id;
    const mLabs = m.labs || [];
    if (!mLabs.length) {
      const emptyGroup = element('section', 'lab-group');
      const head = element('div', 'lab-head');
      const grip = svgSpan('machine-grip', SVG.grip);
      grip.title = '上下拖动调整机器顺序';
      const select = button('lab-name', '', m.display_name, () => setContextLab(m.id, null));
      const dot = element('span', 'status-dot');
      dot.dataset.status = 'offline';
      select.append(dot, element('span', 'lab-name-text', m.display_name));
      attachMachineDragTrigger(grip, select, m);
      const add = button('new-terminal', '', `在 ${m.display_name} 登记 Lab`, () => openRegistrationDialog(m.id));
      add.innerHTML = SVG.plus;
      head.append(grip, select, add);
      head.addEventListener('contextmenu', e => { e.preventDefault(); showMachineContextMenu(e.clientX, e.clientY, m); });
      emptyGroup.append(head);
      mBlock.append(emptyGroup);
      list.append(mBlock);
      continue;
    }

    for (const l of mLabs) {
      const cache = terminals.get(l.id);
      const isOffline = isLabOfflineState(l);
      const isReconnecting = reconnectingLabs.has(l.id);
      const group = element('section', `lab-group${isOffline ? ' is-offline' : ''}`);
      const header = element('div', `lab-head${l.id === labId ? ' current' : ''}${isOffline ? ' is-offline' : ''}`);
      const expanded = !collapsed.has(l.id);
      const groupTitle = labBadgeName(m, l);

      const grip = svgSpan('machine-grip', SVG.grip);
      grip.title = '上下拖动调整机器顺序';

      const toggle = button('caret', '', `${expanded ? '折叠' : '展开'} ${groupTitle}`, () => {
        if (expanded) collapsed.add(l.id);
        else { collapsed.delete(l.id); if (!isOffline) fetchTerminals(l); }
        renderSessions();
      });
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.innerHTML = SVG.caret;

      const select = button('lab-name', '', `选择 ${groupTitle}`, () => {
        setContextLab(m.id, l.id, true);
        if (inspectorOpen && board === 'files' && !isOffline) loadDirectory(l, directories.get(l.id)?.path || '');
      });
      const dot = element('span', 'status-dot');
      dot.dataset.status = isOffline ? 'offline' : (l.status || 'offline');
      select.append(dot, element('span', 'lab-name-text', groupTitle));
      if (isOffline) {
        select.append(element('span', 'lab-offline-tag', isReconnecting ? '（重连中）' : '（断连）'));
      }
      attachMachineDragTrigger(grip, select, m);

      const reconnectBtn = button(
        `lab-reconnect${isReconnecting ? ' is-spinning' : ''}`,
        '',
        isOffline ? `重连 ${groupTitle}` : `探测刷新 ${groupTitle}`,
        e => {
          e.stopPropagation();
          void reconnectMachineLab(l, m);
        },
      );
      reconnectBtn.disabled = isReconnecting;
      reconnectBtn.innerHTML = SVG.refresh;

      const isMultiLab = mLabs.length > 1;
      const removeBtn = button(
        'lab-remove',
        '',
        isMultiLab ? `移除 ${groupTitle}` : `移除机器 ${m.display_name}`,
        e => {
          e.stopPropagation();
          if (isMultiLab) promptRemoveLab(m, l);
          else promptRemoveMachine(m);
        },
      );
      removeBtn.innerHTML = SVG.trash;

      const openNativeWin = element('a', 'open-native-link');
      openNativeWin.href = labNativeUrl(l);
      openNativeWin.target = '_blank';
      openNativeWin.rel = 'noopener noreferrer';
      openNativeWin.referrerPolicy = 'no-referrer';
      openNativeWin.title = `在独立窗口打开原生 JupyterLab (${groupTitle})`;
      openNativeWin.setAttribute('aria-label', `在新窗口打开原生 ${groupTitle}`);
      openNativeWin.innerHTML = SVG.external;

      const add = button('new-terminal', '', `在 ${groupTitle} 新建 Terminal`, e => createTerminal(l, e.shiftKey ? { newWindow: true } : {}));
      add.title = '新建终端（点击至当前窗口，Shift+点击至新窗口）';
      add.innerHTML = SVG.plus;
      add.disabled = isOffline || creatingTerminal.has(l.id) || capabilityUnavailable(l, 'terminals');

      header.append(grip, toggle, select, reconnectBtn, removeBtn, openNativeWin, add);
      header.addEventListener('contextmenu', e => {
        e.preventDefault();
        showLabContextMenu(e.clientX, e.clientY, m, l);
      });
      group.append(header);

      if (expanded) {
        const children = element('div', 'sessions');
        if (isOffline) {
          const residual = offlineTerminalCache(l);
          const { primary, folded } = splitTerminalsForDisplay(l, residual);
          if (primary.length > 0) {
            for (const item of primary) {
              children.append(makeTerminalRow(m, l, item, activeKey, { offline: true, reorderGroup: 'primary', reorderable: primary.length >= 2 }));
            }
          } else if (!folded.length) {
            children.append(message('暂无历史终端'));
          }
          appendFoldedTerminals(children, m, l, folded, activeKey, { offline: true });
        }
        else if (capabilityUnavailable(l, 'terminals')) children.append(message('未提供终端能力'));
        else if (!cache?.items) children.append(message('读取终端中…'));
        else if (!cache.items.length) children.append(message('暂无已打开终端'));
        else {
          const { primary, background, folded } = splitTerminalsForDisplay(l, cache);
          for (const item of primary) {
            children.append(makeTerminalRow(m, l, item, activeKey, { reorderGroup: 'primary', reorderable: primary.length >= 2 }));
          }
          if (background.length > 0 || cleaningBgTerminals.has(l.id)) {
            const bgOpen = expandedBgTerminals.has(l.id);
            const cleaning = cleaningBgTerminals.get(l.id);
            const bgHead = element('div', 'bg-term-bar');
            const bgToggle = button(
              'bg-term-toggle',
              cleaning
                ? `正在清理后台终端 (${cleaning.done}/${cleaning.total})…`
                : `${bgOpen ? '▾' : '▸'} ${background.length} 个后台历史终端`,
              `展开或收起 ${background.length} 个后台历史终端`,
              () => {
                if (cleaning) return;
                if (bgOpen) expandedBgTerminals.delete(l.id);
                else expandedBgTerminals.add(l.id);
                renderSessions();
              },
            );
            bgToggle.disabled = Boolean(cleaning);
            bgHead.append(bgToggle);
            if (!cleaning && background.length > 0) {
              bgHead.append(button(
                'bg-term-clean',
                '批量清理',
                `批量结束这 ${background.length} 个未打开的后台历史终端`,
                e => {
                  e.stopPropagation();
                  promptBatchCleanTerminals(l, background);
                },
              ));
            }
            children.append(bgHead);
            if (bgOpen && !cleaning) {
              for (const item of background) children.append(makeTerminalRow(m, l, item, activeKey, { reorderGroup: 'background', reorderable: background.length >= 2 }));
            }
          }
          appendFoldedTerminals(children, m, l, folded, activeKey);
        }
        group.append(children);
      }
      mBlock.append(group);
    }
    list.append(mBlock);
  }
}

// ---- Zero-Window Hero & Empty Slot Quick Launchers ----
function renderWelcomeHero(container) {
  container.replaceChildren();
  const card = element('div', 'hero-card');

  if (!machines.size) {
    const head = element('div', 'hero-head');
    const txt = element('div');
    txt.append(
      element('h2', '', '欢迎使用 JLX 多机终端工作台'),
      element('p', '', '粘贴任意机器的 JupyterLab 链接即可接入，像桌面窗口一样自由并排管理多机终端。'),
    );
    head.append(txt);
    const cta = button('primary', '＋ 接入第一台机器', '接入 JupyterLab', () => openRegistrationDialog());
    cta.style.alignSelf = 'flex-start';
    cta.style.padding = '9px 18px';
    cta.style.borderRadius = '10px';
    cta.style.border = '0';
    card.append(head, cta);
    container.append(card);
    return;
  }

  const head = element('div', 'hero-head');
  const txt = element('div');
  txt.append(
    element('h2', '', '选择终端打开工作区'),
    element('p', '', '点击终端默认堆叠至当前窗口标签栏，Shift+点击或右键「新建至新窗口」可并排分屏；排好后可保存为跨机预设组合。'),
  );
  head.append(txt);
  card.append(head);

  if (presets.size > 0) {
    const pGroup = element('div', 'hero-group');
    pGroup.append(element('span', 'hero-group-title', '一键打开预设组合'));
    const chips = element('div', 'hero-chips');
    for (const p of presets.values()) {
      const winCount = (p.windows || []).length;
      const tabCount = presetTabsOf(p).length;
      const chip = button('hero-chip', '', `打开预设组合 ${p.name}`, () => activatePreset(p));
      chip.append(
        svgSpan('', SVG.preset),
        element('span', '', p.name),
        element('small', '', tabCount > winCount ? `${winCount}窗·${tabCount}页` : `${winCount} 窗`),
      );
      chips.append(chip);
    }
    pGroup.append(chips);
    card.append(pGroup);
  }

  const activeTerms = [];
  for (const { m, l } of allLabs()) {
    if (isLabOfflineState(l)) continue;
    const { primary } = splitTerminalsForDisplay(l, terminals.get(l.id));
    for (const item of primary.slice(0, 8)) {
      activeTerms.push({ m, l, item });
    }
  }

  if (activeTerms.length > 0) {
    const tGroup = element('div', 'hero-group');
    tGroup.append(element('span', 'hero-group-title', '当前活跃终端'));
    const chips = element('div', 'hero-chips');
    for (const { m, l, item } of activeTerms.slice(0, 14)) {
      const chip = button('hero-chip', '', `打开终端 ${item.name}`, () => {
        setContextLab(m.id, l.id, true);
        openTerminal(l, item.name);
      });
      chip.append(
        svgSpan('', SVG.terminal),
        element('span', '', terminalLabel(l.id, item.name)),
      );
      if (machines.size > 1) chip.append(element('small', '', m.display_name));
      chips.append(chip);
    }
    tGroup.append(chips);
    card.append(tGroup);
  }

  container.append(card);
}

function renderEmptySlotQuick(slotIndex, container) {
  container.replaceChildren();
  const chips = element('div', 'jld-quick-terms');
  let count = 0;
  for (const { m, l } of allLabs()) {
    if (isLabOfflineState(l)) continue;
    const { primary } = splitTerminalsForDisplay(l, terminals.get(l.id));
    for (const item of primary) {
      if (dock?.isDocOpen(docKeyTerminal(l, item.name))) continue;
      if (count++ >= 10) break;
      const chip = button('jld-quick-chip', '', `放入终端 ${item.name}`, () => {
        jlxOpenedTerminals.add(`${l.id}:${item.name}`);
        ensureDock().open(terminalDoc(l, item.name, m), { slot: slotIndex });
        renderSessions();
        saveTab();
      });
      if (item.is_current) chip.append(element('span', 'jld-quick-dot'));
      chip.append(
        svgSpan('session-symbol', SVG.terminal),
        element('span', '', machines.size > 1 ? `${m.display_name} · ${terminalLabel(l.id, item.name)}` : terminalLabel(l.id, item.name)),
      );
      chips.append(chip);
    }
  }
  if (chips.childElementCount) container.append(chips);
}

// ---- Terminal & File Operations ----
async function fetchTerminals(l) {
  if (l?.status === 'online' && capabilityUnavailable(l, 'terminals')) return;
  const entry = terminals.get(l.id) || {};
  if (entry.loading) return entry.loading;
  terminals.set(l.id, entry);
  entry.loading = api(resource(l.id, 'terminals?include_workspace=1')).then(payload => {
    if (Array.isArray(payload)) {
      entry.hasWorkspace = false;
      entry.current = null;
      entry.items = sortTerminalItems(l.id, payload);
    } else {
      entry.hasWorkspace = Boolean(payload?.has_workspace);
      entry.current = payload?.current || null;
      const raw = Array.isArray(payload?.items) ? payload.items : [];
      entry.items = sortTerminalItems(l.id, raw);
    }
    entry.error = null;
    l.status = 'online';
    l.cached_terminals = entry.items.slice(0, 100);
    pruneFoldedTerminalNames(l.id, entry.items.map(it => it.name));
    pruneMarkedTerminalNames(l.id, entry.items.map(it => it.name));
    if (l.capabilities && typeof l.capabilities === 'object') {
      l.capabilities.terminals = true;
    }
    dock?.setLabOffline(l.id, false, new Set(entry.items.map(it => it.name)));
  }).catch(error => {
    entry.error = error.message;
    l.status = 'offline';
    dock?.setLabOffline(l.id, true);
  }).finally(() => {
    entry.loading = null;
    renderSessions();
    updateWorkspaceChrome();
    dock?.refreshEmptyPanes();
  });
  return entry.loading;
}

let refreshingAllMachines = false;
async function refreshAllMachinesAction() {
  if (refreshingAllMachines) return;
  const btn = $('#refresh-sessions');
  refreshingAllMachines = true;
  if (btn) {
    btn.classList.add('is-spinning');
    btn.disabled = true;
  }
  try {
    try {
      const request = ++bootstrapGeneration;
      const result = await api('/api/v1/bootstrap');
      applyBootstrap(result, request);
    } catch {}
    await Promise.allSettled(allLabs().map(({ m, l }) => reconnectMachineLab(l, m)));
  } finally {
    refreshingAllMachines = false;
    if (btn) {
      btn.classList.remove('is-spinning');
      btn.disabled = false;
    }
  }
}

function refreshAllSessions() {
  for (const { l } of allLabs()) {
    if (!collapsed.has(l.id)) fetchTerminals(l);
  }
}

async function createTerminal(l, options = {}) {
  if (creatingTerminal.has(l.id)) return;
  setContextLab(l.machine_id, l.id, true);
  creatingTerminal.add(l.id);
  renderSessions();
  try {
    const { name } = await api(resource(l.id, 'terminals'), 'POST');
    // Jupyter can hand a new terminal the name of a deleted one; drop any stale local alias/marks.
    removeTermAlias(l.id, name);
    removeFoldedTerminalNames(l.id, [name], { sync: false });
    removeMarkedTerminalNames(l.id, [name], { sync: false });
    jlxOpenedTerminals.add(`${l.id}:${name}`);
    activePresetId = null;
    renderPresets();
    const doc = terminalDoc(l, name, machines.get(l.machine_id), true);
    if (Number.isInteger(options.stackSlot)) {
      openIn(doc, { stack: true, slot: options.stackSlot });
    } else if (options.newWindow) {
      openIn(doc, { newWindow: true });
    } else {
      openIn(doc);
    }
    if (matchMedia('(max-width: 680px)').matches) closeDrawers();
    await terminals.get(l.id)?.loading;
    await fetchTerminals(l);
  } catch (error) {
    toast(error.message);
  } finally {
    creatingTerminal.delete(l.id);
    renderSessions();
  }
}

function openIn(doc, options = {}) {
  ensureDock().open(doc, options);
  renderSessions();
  updateWorkspaceChrome();
  saveTab();
}
function openNative(l) { openIn(nativeDoc(l)); }
function openTerminal(l, name, options = {}) {
  jlxOpenedTerminals.add(`${l.id}:${name}`);
  openIn(terminalDoc(l, name, machines.get(l.machine_id)), options);
}
function openFile(l, row, options = {}) {
  activePresetId = null;
  renderPresets();
  openIn(fileDoc(l, row.path, machines.get(l.machine_id)), options);
  if (matchMedia('(max-width: 960px)').matches) closeDrawers();
}

function setContextLab(mId, lId, save = true) {
  const prevLab = labId;
  machineId = mId || machines.keys().next().value || null;
  const m = machines.get(machineId);
  const targetLab = m?.labs.find(item => item.id === lId) || m?.labs[0] || null;
  labId = targetLab?.id || null;

  ensureDock();
  renderSessions();
  renderHost();
  renderFiles();
  updateWorkspaceChrome();

  if (targetLab && prevLab !== labId && inspectorOpen && board === 'files') {
    loadDirectory(targetLab, directories.get(targetLab.id)?.path || '');
  }
  if (pendingObservations()) scheduleObservations();
  if (save) {
    remember();
    saveTab();
  }
}

// ---- Inspector Drawer (Files & Host Info) ----
function setInspector(nextBoard, forceOpen) {
  const wantOpen = forceOpen !== undefined ? forceOpen : (!inspectorOpen || board !== nextBoard);
  board = nextBoard;
  inspectorOpen = wantOpen;
  $('#inspector').hidden = !inspectorOpen;
  $('#files-board').hidden = board !== 'files';
  $('#host-board').hidden = board !== 'host';
  $('#show-files').setAttribute('aria-pressed', String(inspectorOpen && board === 'files'));
  $('#show-host').setAttribute('aria-pressed', String(inspectorOpen && board === 'host'));
  if (inspectorOpen && board === 'host') {
    void loadConfigureStatus(false);
    void loadGpuHealthForMachine(machine() || machines.values().next().value || null, false);
  } else {
    stopGpuIdleStream();
  }

  const shell = $('#shell');
  shell.classList.toggle('board-open', inspectorOpen && matchMedia('(max-width: 680px)').matches);
  if (inspectorOpen) shell.classList.remove('sessions-open');
  syncDrawers();

  const currentLab = lab();
  if (inspectorOpen && board === 'files' && currentLab) {
    const entry = directories.get(currentLab.id);
    if (!entry?.loading && !entry?.rows) loadDirectory(currentLab, entry?.path || '');
  }
  renderFiles();
  renderHost();
  if (inspectorOpen && board === 'host') applyCfgDockHeight();
  saveTab();
}

function syncDrawers() {
  const shell = $('#shell');
  const sessionsOpen = shell.classList.contains('sessions-open');
  const boardOpen = shell.classList.contains('board-open');
  $('#drawer-scrim').hidden = !sessionsOpen && !boardOpen;
  let activeMob = 'workspace';
  if (sessionsOpen) activeMob = 'sessions';
  else if (boardOpen) activeMob = board;
  for (const btn of document.querySelectorAll('#mobile-nav button')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.mobileTab === activeMob));
  }
}

function closeDrawers() {
  const shell = $('#shell');
  shell.classList.remove('sessions-open');
  if (shell.classList.contains('board-open')) {
    shell.classList.remove('board-open');
    if (matchMedia('(max-width: 680px)').matches) {
      inspectorOpen = false;
      $('#inspector').hidden = true;
      $('#show-files').setAttribute('aria-pressed', 'false');
      $('#show-host').setAttribute('aria-pressed', 'false');
    }
  }
  syncDrawers();
  if (!inspectorOpen || board !== 'host') stopGpuIdleStream();
}

function openMobileView(view) {
  const shell = $('#shell');
  if (view === 'workspace') {
    closeDrawers();
    return;
  }
  if (view === 'sessions') {
    if (shell.classList.contains('sessions-open')) {
      closeDrawers();
      return;
    }
    if (matchMedia('(max-width: 680px)').matches) {
      inspectorOpen = false;
      $('#inspector').hidden = true;
    }
    shell.classList.remove('board-open');
    shell.classList.add('sessions-open');
    syncDrawers();
    return;
  }
  const targetBoard = view === 'host' ? 'host' : 'files';
  if (shell.classList.contains('board-open') && board === targetBoard) {
    closeDrawers();
    return;
  }
  setInspector(targetBoard, true);
  shell.classList.add('board-open');
  syncDrawers();
}

// ---- GPU Health Monitor Thumbnail (reads upstream gpu_idle /api/state & /api/events) ----
const GPU_IDLE_PALETTE = ['#2563eb', '#ea580c', '#10b981', '#db2777', '#7c3aed', '#0891b2', '#d97706', '#475569'];
const GPU_MODE_LABEL = { pdc: 'PDC 空转', sglang: 'SGLang 补流', external: '外部占用', paused: '已暂停', observing: '观察中' };
const GPU_MODE_CLS = { pdc: 'good', sglang: 'info', external: 'warn', paused: 'warn', observing: 'idle' };

const gpuIdleState = {
  entries: new Map(), // machineId -> { loading, data, parsed, fetchedAt, error, stream, streamUrl, streamError }
  range: 60,
  hiddenSeries: new Set(),
  collapsedNodes: new Set(),
  activeMachineId: null,
};

function gpuNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function gpuPct(v) {
  const n = gpuNum(v);
  return n !== null && n >= 0 && n <= 100 ? n : null;
}

function gpuTs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e11 ? v : v * 1000;
  if (typeof v === 'string' && v.trim()) {
    if (/^\d+(?:\.\d+)?$/.test(v.trim())) return gpuTs(Number(v));
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function gpuFmtGiB(mib) {
  const n = gpuNum(mib);
  if (n === null) return '—';
  const g = n / 1024;
  return g >= 1024 ? `${(g / 1024).toFixed(1).replace(/\.0$/, '')}T` : `${g.toFixed(1).replace(/\.0$/, '')}G`;
}

function gpuFmtClock(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '—';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function normGpuHistItem(s) {
  if (!s || typeof s !== 'object') return null;
  const t = gpuTs(s.timestamp);
  if (t === null) return null;
  return { ts: t, average: gpuPct(s.average), interval: gpuNum(s.interval), mode: s.mode || '' };
}

function applyGpuSnapshotFull(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hm = new Map();
  (Array.isArray(raw.history) ? raw.history : []).forEach(it => {
    const n = normGpuHistItem(it);
    if (n) hm.set(n.ts, n);
  });
  const hist = [...hm.values()].sort((a, b) => a.ts - b.ts);
  const nodeHist = {};
  const nh = raw.node_history && typeof raw.node_history === 'object' ? raw.node_history : {};
  for (const k of Object.keys(nh)) {
    const arr = Array.isArray(nh[k]) ? nh[k] : [];
    nodeHist[k] = arr
      .map(pt => (Array.isArray(pt) ? { ts: gpuTs(pt[0]), v: gpuPct(pt[1]) } : null))
      .filter(p => p && p.ts !== null && p.v !== null)
      .sort((a, b) => a.ts - b.ts);
  }
  const markers = (Array.isArray(raw.markers) ? raw.markers : [])
    .map(m => ({ ts: gpuTs(m.timestamp), kind: m.kind || 'system', label: m.label || '' }))
    .filter(m => m.ts !== null);
  return { raw, hist, nodeHist, markers };
}

function applyGpuSnapshotTick(parsed, tick) {
  if (!parsed || !parsed.raw) return applyGpuSnapshotFull(tick);
  parsed.raw = Object.assign({}, parsed.raw, tick);
  const endTs = gpuTs(parsed.raw.timestamp) ?? Date.now();
  const cutoff = endTs - 3600 * 1000;
  (Array.isArray(tick.history_append) ? tick.history_append : []).forEach(it => {
    const n = normGpuHistItem(it);
    if (!n) return;
    if (parsed.hist.length && parsed.hist[parsed.hist.length - 1].ts === n.ts) {
      parsed.hist[parsed.hist.length - 1] = n;
    } else {
      parsed.hist.push(n);
    }
  });
  while (parsed.hist.length && parsed.hist[0].ts < cutoff) parsed.hist.shift();
  const nha = tick.node_history_append && typeof tick.node_history_append === 'object' ? tick.node_history_append : {};
  for (const k of Object.keys(nha)) {
    const arr = parsed.nodeHist[k] || (parsed.nodeHist[k] = []);
    (Array.isArray(nha[k]) ? nha[k] : []).forEach(pt => {
      if (!Array.isArray(pt)) return;
      const t = gpuTs(pt[0]);
      const v = gpuPct(pt[1]);
      if (t === null || v === null) return;
      if (arr.length && arr[arr.length - 1].ts === t) arr[arr.length - 1] = { ts: t, v };
      else arr.push({ ts: t, v });
    });
    while (arr.length && arr[0].ts < cutoff) arr.shift();
  }
  (Array.isArray(tick.markers_append) ? tick.markers_append : []).forEach(m => {
    const t = gpuTs(m.timestamp);
    if (t !== null) parsed.markers.push({ ts: t, kind: m.kind || 'system', label: m.label || '' });
  });
  while (parsed.markers.length && parsed.markers[0].ts < cutoff) parsed.markers.shift();
  return parsed;
}

function stopGpuIdleStream() {
  for (const entry of gpuIdleState.entries.values()) {
    if (entry.stream) {
      try { entry.stream.close(); } catch {}
      entry.stream = null;
      entry.streamUrl = null;
    }
  }
}

function ensureGpuIdleStream(mId, entry) {
  const dashUrl = entry?.data?.dashboard_url;
  if (!inspectorOpen || board !== 'host' || gpuIdleState.activeMachineId !== mId || !entry?.data?.available || !dashUrl) {
    if (entry?.stream) {
      try { entry.stream.close(); } catch {}
      entry.stream = null;
      entry.streamUrl = null;
    }
    return;
  }
  const eventsUrl = `${dashUrl.replace(/\/$/, '')}/api/events`;
  if (entry.stream && entry.streamUrl === eventsUrl && entry.stream.readyState !== EventSource.CLOSED) {
    return;
  }
  stopGpuIdleStream();
  try {
    const stream = new EventSource(eventsUrl);
    entry.stream = stream;
    entry.streamUrl = eventsUrl;
    stream.onmessage = ev => {
      if (gpuIdleState.activeMachineId !== mId || !inspectorOpen || board !== 'host') {
        try { stream.close(); } catch {}
        return;
      }
      try {
        const msg = JSON.parse(ev.data);
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
        entry.parsed = msg.type === 'tick' ? applyGpuSnapshotTick(entry.parsed, msg) : applyGpuSnapshotFull(msg);
        entry.fetchedAt = Date.now();
        entry.streamError = false;
        refreshGpuHealthDom(mId);
      } catch {}
    };
    stream.onerror = () => {
      entry.streamError = true;
      refreshGpuHealthDom(mId);
    };
  } catch {}
}

async function loadGpuHealthForMachine(m, forceRefresh = false) {
  if (!m) {
    gpuIdleState.activeMachineId = null;
    stopGpuIdleStream();
    return;
  }
  const mId = m.id;
  gpuIdleState.activeMachineId = mId;
  let entry = gpuIdleState.entries.get(mId);
  if (!entry) {
    entry = { loading: false, data: null, parsed: null, fetchedAt: 0, error: null, stream: null, streamUrl: null, streamError: false };
    gpuIdleState.entries.set(mId, entry);
  }
  const fresh = !forceRefresh && entry.data && (Date.now() - entry.fetchedAt < 10000);
  if (fresh) {
    ensureGpuIdleStream(mId, entry);
    return;
  }
  if (entry.loading && !forceRefresh) return;
  entry.loading = true;
  entry.error = null;
  refreshGpuHealthDom(mId);
  try {
    const data = await api(`/api/v1/machines/${encodeURIComponent(mId)}/gpu-idle?refresh=${forceRefresh ? '1' : '0'}`);
    entry.data = data;
    entry.parsed = data?.available && data.snapshot ? applyGpuSnapshotFull(data.snapshot) : null;
    entry.fetchedAt = Date.now();
    entry.streamError = false;
  } catch (err) {
    entry.error = err.message || '加载失败';
  } finally {
    entry.loading = false;
    ensureGpuIdleStream(mId, entry);
    refreshGpuHealthDom(mId);
  }
}

function gpuNodeNames(parsed) {
  if (!parsed?.raw) return [];
  const names = new Set(Object.keys(parsed.nodeHist || {}));
  (Array.isArray(parsed.raw.nodes) ? parsed.raw.nodes : []).forEach(n => {
    if (n?.node) names.add(String(n.node));
  });
  return [...names].sort();
}

function gpuNodeColor(name, allNames) {
  const i = allNames.indexOf(String(name));
  return GPU_IDLE_PALETTE[i < 0 ? 0 : i % GPU_IDLE_PALETTE.length];
}

function gpuCardTileStatus(g, n, raw) {
  const c = n.pdc_control || {};
  const p = n.pdc || {};
  const age = gpuNum(n.age);
  const staleLim = gpuNum(raw.sample_stale_seconds) || 90;
  if (g.stale !== false || n.error || age === null || age > staleLim) return { text: '过期', cls: 'warn', owner: 'stale' };
  const procs = Array.isArray(g.processes) ? g.processes : [];
  if (procs.some(x => x.owner === 'external')) return { text: '外部', cls: 'warn', owner: 'external' };
  if (c.blocked) return { text: '受阻', cls: 'bad', owner: 'stale' };
  const idx = gpuNum(g.index);
  const instances = Array.isArray(p.instances) ? p.instances.filter(Boolean) : [];
  const liveInst = instances.filter(i => gpuNum(i.gpu_index) === idx && (i.alive === true || (i.alive == null && ['starting', 'running', 'degraded'].includes(i.status))));
  if (c.state === 'stopping' && liveInst.length) return { text: '释放', cls: 'warn', owner: 'pdc' };
  if (liveInst.some(i => i.alive !== false && i.status === 'running' && gpuNum(i.ok) > 0)) return { text: 'PDC', cls: 'good', owner: 'pdc' };
  if (liveInst.some(i => i.status === 'starting') || (c.state === 'starting' && (c.eligible_indices || []).includes(idx))) return { text: '预热', cls: 'warn', owner: 'pdc' };
  if (c.state === 'paused') return { text: '暂停', cls: 'idle', owner: 'idle' };
  return { text: '空闲', cls: 'idle', owner: 'idle' };
}

function buildGpuThumbChart(parsed, mId) {
  const wrap = element('div', 'gpu-thumb-chart-card');
  const raw = parsed.raw || {};
  const allNames = gpuNodeNames(parsed);
  const lastHistTs = parsed.hist.length ? parsed.hist[parsed.hist.length - 1].ts : null;
  const dataEnd = gpuTs(raw.timestamp);
  const end = dataEnd !== null && lastHistTs !== null ? Math.max(dataEnd, lastHistTs) : (dataEnd ?? lastHistTs ?? Date.now());
  const rangeMs = gpuIdleState.range * 60000;
  const start = end - rangeMs;
  const samples = parsed.hist.filter(s => s.ts >= start && s.ts <= end);
  const valid = samples.filter(s => s.average !== null);
  const latest = valid.length ? valid[valid.length - 1] : null;

  const top = element('div', 'gpu-thumb-subhead');
  const titleLeft = element('span', 'gpu-thumb-title', '活跃趋势');
  if (latest) {
    titleLeft.append(element('strong', 'gpu-thumb-avg', ` ${latest.average.toFixed(1).replace(/\.0$/, '')}%`));
  }
  const rangeSeg = element('div', 'gpu-range-seg');
  for (const r of [15, 60]) {
    const rb = button('', `${r}m`, `查看最近 ${r} 分钟`, () => {
      gpuIdleState.range = r;
      refreshGpuHealthDom(mId);
    });
    rb.setAttribute('aria-pressed', String(gpuIdleState.range === r));
    rangeSeg.append(rb);
  }
  top.append(titleLeft, rangeSeg);
  wrap.append(top);

  const svgBox = element('div', 'gpu-svg-wrap');
  const NS = 'http://www.w3.org/2000/svg';
  const W = 248;
  const H = 96;
  const pad = { l: 28, r: 8, t: 8, b: 18 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;
  const X = t => pad.l + ((t - start) / rangeMs) * pw;
  const Y = v => pad.t + (1 - v / 100) * ph;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'GPU 利用率趋势缩略图');
  const add = (tag, attrs) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, val] of Object.entries(attrs)) node.setAttribute(k, String(val));
    svg.append(node);
    return node;
  };

  const lo = gpuPct(raw.rules?.increase_below);
  const hi = gpuPct(raw.rules?.decrease_above);
  if (lo !== null && hi !== null) {
    add('rect', { x: pad.l, y: Y(hi), width: pw, height: Math.max(0, Y(lo) - Y(hi)), class: 'gpu-band' });
    add('line', { x1: pad.l, x2: pad.l + pw, y1: Y(lo), y2: Y(lo), class: 'gpu-thresh' });
    add('line', { x1: pad.l, x2: pad.l + pw, y1: Y(hi), y2: Y(hi), class: 'gpu-thresh' });
  }
  for (const v of [0, 50, 100]) {
    const yy = Y(v);
    add('line', { x1: pad.l, x2: pad.l + pw, y1: yy, y2: yy, class: 'gpu-grid-line' });
    const lbl = add('text', { x: pad.l - 4, y: yy + 3, 'text-anchor': 'end', class: 'gpu-axis-txt' });
    lbl.textContent = `${v}%`;
  }
  for (const [idx, frac] of [[0, 0], [1, 0.5], [2, 1]]) {
    const lbl = add('text', {
      x: pad.l + pw * frac,
      y: H - 4,
      'text-anchor': idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle',
      class: 'gpu-axis-txt',
    });
    lbl.textContent = gpuFmtClock(start + rangeMs * frac);
  }

  for (const mk of (parsed.markers || [])) {
    if (mk.ts < start || mk.ts > end) continue;
    const col = { preempt: '#f59e0b', pdc: '#10b981', sglang: '#2563eb', pause: '#f59e0b', resume: '#10b981' }[mk.kind] || '#94a3b8';
    add('line', { x1: X(mk.ts), x2: X(mk.ts), y1: pad.t, y2: pad.t + ph, class: 'gpu-marker-line', style: `stroke:${col}` });
  }

  const pts = samples.map(s => ({ ts: s.ts, v: s.average, x: X(s.ts), y: s.average === null ? null : Y(s.average), interval: s.interval }));
  const segs = [];
  let cur = [];
  let prevTs = null;
  let prevInt = null;
  for (const p of pts) {
    if (p.v === null) {
      if (cur.length) segs.push(cur);
      cur = [];
      prevTs = null;
      continue;
    }
    const maxGap = Math.max(35000, (prevInt || 10) * 1000 + 30000);
    if (prevTs !== null && p.ts - prevTs > maxGap) {
      if (cur.length) segs.push(cur);
      cur = [];
    }
    cur.push(p);
    prevTs = p.ts;
    prevInt = p.interval;
  }
  if (cur.length) segs.push(cur);

  if (!gpuIdleState.hiddenSeries.has('__total__')) {
    const base = Y(0);
    for (const seg of segs) {
      if (seg.length < 2) continue;
      const dStr = seg.map(p => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' L ');
      add('path', { d: `M ${seg[0].x.toFixed(1)} ${base.toFixed(1)} L ${dStr} L ${seg[seg.length - 1].x.toFixed(1)} ${base.toFixed(1)} Z`, class: 'gpu-area' });
      add('path', { d: `M ${dStr}`, class: 'gpu-line-total' });
    }
  }

  const nodeSeriesMap = {};
  for (const name of allNames) {
    const arr = (parsed.nodeHist[name] || []).filter(p => p.ts >= start && p.ts <= end);
    nodeSeriesMap[name] = arr;
    if (gpuIdleState.hiddenSeries.has(name) || !arr.length) continue;
    const color = gpuNodeColor(name, allNames);
    const nsegs = [];
    let nc = [];
    let pv = null;
    for (const p of arr) {
      if (pv !== null && p.ts - pv > 45000) {
        if (nc.length) nsegs.push(nc);
        nc = [];
      }
      nc.push({ x: X(p.ts), y: Y(p.v) });
      pv = p.ts;
    }
    if (nc.length) nsegs.push(nc);
    for (const sg of nsegs) {
      if (sg.length < 2) continue;
      add('path', { d: `M ${sg.map(p => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' L ')}`, class: 'gpu-node-line', style: `stroke:${color}` });
    }
    if (arr.length === 1) {
      add('circle', { cx: X(arr[0].ts), cy: Y(arr[0].v), r: 2.5, style: `fill:${color}` });
    }
  }

  if (latest && !gpuIdleState.hiddenSeries.has('__total__')) {
    add('circle', { cx: X(latest.ts), cy: Y(latest.average), r: 2.8, class: 'gpu-dotmark' });
  }

  const tip = element('div', 'gpu-thumb-tip');
  tip.hidden = true;
  const cross = add('line', { x1: pad.l, x2: pad.l, y1: pad.t, y2: pad.t + ph, class: 'gpu-cross', visibility: 'hidden' });
  const hit = add('rect', { x: pad.l, y: pad.t, width: pw, height: ph, class: 'gpu-hit' });
  const hideTip = () => {
    cross.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  const onHover = ev => {
    if (!pts.length) return;
    const rect = svg.getBoundingClientRect();
    const mx = ((ev.clientX - rect.left) * W) / Math.max(1, rect.width);
    let loIdx = 0;
    let hiIdx = pts.length - 1;
    while (loIdx < hiIdx) {
      const mid = (loIdx + hiIdx) >> 1;
      if (pts[mid].x < mx) loIdx = mid + 1;
      else hiIdx = mid;
    }
    let i = loIdx;
    if (i > 0 && mx - pts[i - 1].x < pts[i].x - mx) i -= 1;
    const p = pts[i];
    cross.setAttribute('x1', String(p.x));
    cross.setAttribute('x2', String(p.x));
    cross.setAttribute('visibility', 'visible');
    const parts = [`${gpuFmtClock(p.ts)} · 均值 ${p.v === null ? '—' : `${p.v.toFixed(1).replace(/\.0$/, '')}%`}`];
    if (allNames.length > 1) {
      for (const name of allNames.slice(0, 4)) {
        const arr = nodeSeriesMap[name] || [];
        let found = null;
        for (const pt of arr) {
          if (Math.abs(pt.ts - p.ts) <= 20000 && (!found || Math.abs(pt.ts - p.ts) < Math.abs(found.ts - p.ts))) {
            found = pt;
          }
        }
        parts.push(`${name.split('.').slice(-2).join('.')}: ${found ? `${found.v.toFixed(0)}%` : '—'}`);
      }
    }
    tip.textContent = parts.join(' | ');
    tip.hidden = false;
  };
  hit.addEventListener('pointermove', onHover);
  hit.addEventListener('pointerdown', onHover);
  hit.addEventListener('pointerleave', hideTip);

  svgBox.append(svg, tip);
  if (!valid.length) {
    svgBox.append(element('div', 'gpu-svg-empty', '当前窗口暂无采样'));
  }
  wrap.append(svgBox);

  if (allNames.length > 0) {
    const legend = element('div', 'gpu-thumb-legend');
    const mkLegendBtn = (key, label, color, isDash = false) => {
      const b = button(`gpu-legend-btn${gpuIdleState.hiddenSeries.has(key) ? ' off' : ''}`, '', `切换显示 ${label}`, () => {
        if (gpuIdleState.hiddenSeries.has(key)) gpuIdleState.hiddenSeries.delete(key);
        else gpuIdleState.hiddenSeries.add(key);
        refreshGpuHealthDom(mId);
      });
      const sw = element('span', `gpu-legend-sw${isDash ? ' dash' : ''}`);
      if (color) sw.style.background = color;
      b.append(sw, element('span', '', label));
      return b;
    };
    if (allNames.length > 1) {
      legend.append(mkLegendBtn('__total__', '均值', null, true));
    }
    for (const name of allNames) {
      legend.append(mkLegendBtn(name, name, gpuNodeColor(name, allNames), false));
    }
    wrap.append(legend);
  }
  return wrap;
}

function buildGpuCardsGrid(parsed, mId) {
  const raw = parsed.raw || {};
  const nodes = Array.isArray(raw.nodes) ? raw.nodes.filter(n => n && typeof n === 'object') : [];
  const allNames = gpuNodeNames(parsed);
  const box = element('div', 'gpu-thumb-nodes');
  if (!nodes.length) {
    box.append(element('div', 'gpu-health-empty', '等待节点上报 GPU 数据…'));
    return box;
  }

  const multiNode = nodes.length > 1;
  for (const n of nodes) {
    const gpus = Array.isArray(n.gpus) ? n.gpus : [];
    const validU = gpus.map(g => gpuPct(g.util)).filter(v => v !== null);
    const avgU = validU.length ? validU.reduce((a, b) => a + b, 0) / validU.length : null;
    const sumM = gpus.reduce((a, g) => a + (gpuNum(g.memory_used) || 0), 0);
    const totM = gpus.reduce((a, g) => a + (gpuNum(g.memory_total) || 0), 0);

    const nodeKey = `${mId}:${n.node || 'node'}`;
    const group = element(multiNode ? 'details' : 'div', 'gpu-node-group');
    if (multiNode) {
      group.open = !gpuIdleState.collapsedNodes.has(nodeKey);
      group.addEventListener('toggle', () => {
        if (group.open) gpuIdleState.collapsedNodes.delete(nodeKey);
        else gpuIdleState.collapsedNodes.add(nodeKey);
      });
    }

    const head = element(multiNode ? 'summary' : 'div', 'gpu-node-head');
    const titleWrap = element('span', 'gpu-node-title');
    const sw = element('span', 'gpu-node-sw');
    sw.style.background = gpuNodeColor(n.node, allNames);
    titleWrap.append(sw, element('span', 'gpu-node-name', String(n.node || 'node')));
    const summaryTxt = `${avgU !== null ? `${avgU.toFixed(0)}%` : '—'} · ${totM ? `${gpuFmtGiB(sumM)}/${gpuFmtGiB(totM)}` : '—'}`;
    head.append(titleWrap, element('span', 'gpu-node-meta', summaryTxt));
    group.append(head);

    const grid = element('div', 'gpu-mini-grid');
    for (const g of gpus) {
      const st = gpuCardTileStatus(g, n, raw);
      const tile = element('div', 'gpu-mini-tile');
      tile.dataset.owner = st.owner;

      const tHead = element('div', 'gpu-mini-head');
      tHead.append(
        element('span', 'gpu-mini-idx', `#${g.index ?? '—'}`),
        element('span', `gpu-mini-pill ${st.cls}`, st.text),
      );

      const uVal = gpuPct(g.util);
      const uRow = element('div', 'gpu-mini-row');
      uRow.append(element('span', '', '利用率'), element('strong', '', uVal === null ? '—' : `${uVal.toFixed(0)}%`));
      const uBar = element('div', `gpu-mini-bar${uVal >= 95 ? ' full' : uVal >= 85 ? ' hot' : ''}`);
      const ui = element('i');
      ui.style.width = `${uVal ?? 0}%`;
      uBar.append(ui);

      const mUsed = gpuNum(g.memory_used);
      const mTot = gpuNum(g.memory_total);
      const mPct = mUsed !== null && mTot ? Math.min(100, (mUsed / mTot) * 100) : null;
      const mRow = element('div', 'gpu-mini-row');
      mRow.append(element('span', '', '显存'), element('span', '', mTot ? `${gpuFmtGiB(mUsed)}/${gpuFmtGiB(mTot)}` : '—'));
      const mBar = element('div', `gpu-mini-bar mem${mPct >= 92 ? ' full' : mPct >= 75 ? ' hot' : ''}`);
      const mi = element('i');
      mi.style.width = `${mPct ?? 0}%`;
      mBar.append(mi);

      tile.append(tHead, uRow, uBar, mRow, mBar);
      grid.append(tile);
    }
    group.append(grid);
    box.append(group);
  }
  return box;
}

function buildGpuHealthSection(m) {
  const sec = element('section', 'gpu-health-section');
  sec.dataset.gpuHealthFor = m.id;
  sec.setAttribute('aria-label', 'GPU 健康监控');

  const entry = gpuIdleState.entries.get(m.id);
  const data = entry?.data || null;
  const parsed = entry?.parsed || null;
  const raw = parsed?.raw || null;
  const isCpuOnly = data ? !data.has_gpu : false;

  const head = element('div', 'gpu-health-head');
  const headTop = element('div', 'gpu-health-head-top');
  const titleWrap = element('div', 'gpu-health-title');
  titleWrap.append(element('strong', '', 'GPU 健康监控'));

  const topActs = element('div', 'gpu-health-acts');
  if (isCpuOnly) {
    topActs.append(element('span', 'gpu-mini-pill idle', '无GPU挂载'));
  } else if (data?.available && raw) {
    const mode = raw.mode || 'observing';
    const cls = entry?.streamError ? 'warn' : (GPU_MODE_CLS[mode] || 'idle');
    const lbl = entry?.streamError ? '断开' : (GPU_MODE_LABEL[mode] || mode);
    topActs.append(element('span', `gpu-mini-pill ${cls}`, lbl));
  }
  const refBtn = button('gpu-refresh-btn', '', '刷新 GPU 健康监控状态', () => {
    void loadGpuHealthForMachine(m, true);
  });
  refBtn.disabled = Boolean(entry?.loading);
  refBtn.append(svgSpan('ico-svg', SVG.refresh));
  topActs.append(refBtn);
  headTop.append(titleWrap, topActs);
  head.append(headTop);

  if (data?.available && data?.dashboard_url) {
    const nodes = Array.isArray(raw?.nodes) ? raw.nodes : [];
    const totalGpus = nodes.reduce((acc, n) => acc + ((Array.isArray(n?.gpus) ? n.gpus.length : 0)), 0);
    const headSub = element('div', 'gpu-health-head-sub');
    const metaTxt = nodes.length ? `${nodes.length} 节点 · ${totalGpus} 张 GPU` : '已连接 GPU idle';
    headSub.append(element('span', 'gpu-health-submeta', metaTxt));
    const openLink = element('a', 'gpu-open-link', '打开监控台 ↗');
    openLink.href = data.dashboard_url;
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    openLink.referrerPolicy = 'no-referrer';
    openLink.title = '在新窗口打开完整 GPU 空转监控台';
    headSub.append(openLink);
    head.append(headSub);
  }
  sec.append(head);

  if (entry?.loading && !data) {
    sec.append(element('div', 'gpu-health-empty', '正在连接 GPU idle 监控…'));
    return sec;
  }
  if (entry?.error && !data) {
    sec.append(element('div', 'gpu-health-empty is-err', `读取失败：${entry.error}`));
    return sec;
  }
  if (!data) {
    sec.append(element('div', 'gpu-health-empty', '准备获取 GPU 状态…'));
    return sec;
  }
  if (!data.has_gpu) {
    sec.append(element('div', 'gpu-health-empty is-cpu', '无GPU挂载'));
    return sec;
  }
  if (!data.available || !parsed) {
    const miss = element('div', 'gpu-health-empty');
    miss.append(
      element('div', '', data.reason || '未检测到 GPU idle 服务'),
      element('small', '', '可在该机运行 bash ~/configure/gpu_idle/run.sh start 后点击右上角刷新'),
    );
    sec.append(miss);
    return sec;
  }

  sec.append(buildGpuThumbChart(parsed, m.id), buildGpuCardsGrid(parsed, m.id));
  return sec;
}

function refreshGpuHealthDom(mId) {
  const m = machines.get(mId);
  if (!m) return;
  const hostBox = $('#host-details');
  if (!hostBox) return;
  const existing = hostBox.querySelector(`.gpu-health-section[data-gpu-health-for="${CSS.escape(mId)}"]`);
  if (!existing) return;
  existing.replaceWith(buildGpuHealthSection(m));
}

// ---- Files Board ----
function renderBreadcrumbs(l, path) {
  const bar = $('#folder-path');
  bar.replaceChildren();
  bar.append(button('crumb-btn', '/', '根目录', () => l && loadDirectory(l, '')));
  if (!path) { bar.title = '/'; return; }
  let acc = '';
  for (const part of path.split('/').filter(Boolean)) {
    acc = acc ? `${acc}/${part}` : part;
    const target = acc;
    bar.append(element('span', 'crumb-sep', '/'), button('crumb-btn', part, '/' + target, () => l && loadDirectory(l, target)));
  }
  bar.title = '/' + path;
  bar.scrollLeft = bar.scrollWidth;
}

function fileIcon(row) {
  if (row.type === 'directory') return { cls: 'file-type is-dir', svg: SVG.folder };
  if (row.type === 'notebook' || row.name.endsWith('.ipynb')) return { cls: 'file-type is-nb', svg: SVG.notebook };
  if (row.name.endsWith('.py')) return { cls: 'file-type is-py', svg: SVG.python };
  return { cls: 'file-type', svg: SVG.file };
}

let selectedFilePath = null;
function renderFiles() {
  const currentLab = lab();
  const currentMachine = currentLab ? machines.get(currentLab.machine_id) : null;
  $('#files-lab-label').textContent = currentLab ? labBadgeName(currentMachine, currentLab) : '';

  const entry = directories.get(currentLab?.id);
  const path = entry?.path || '';
  renderBreadcrumbs(currentLab, path);
  $('#parent-folder').disabled = !path || capabilityUnavailable(currentLab, 'contents');
  $('#refresh-files').disabled = !currentLab || isLabOfflineState(currentLab) || capabilityUnavailable(currentLab, 'contents');
  $('#upload-files').disabled = !currentLab || isLabOfflineState(currentLab) || capabilityUnavailable(currentLab, 'contents') || Boolean(entry?.uploading);
  for (const b of document.querySelectorAll('#file-menu button')) {
    const needsContents = b.dataset.kind !== 'native';
    b.disabled = !currentLab || (needsContents && (isLabOfflineState(currentLab) || capabilityUnavailable(currentLab, 'contents'))) || entry?.loading || entry?.creating || (b.dataset.kind === 'upload' && Boolean(entry?.uploading));
  }

  const list = $('#file-list');
  list.replaceChildren();
  if (!currentLab) list.append(message('先接入机器以浏览文件。'));
  else if (isLabOfflineState(currentLab)) list.append(message('机器已下线，重连后可浏览文件。'));
  else if (capabilityUnavailable(currentLab, 'contents')) list.append(message('此实例未提供文件能力。'));
  else if (entry?.error) list.append(message(entry.error, true));
  else if (!entry?.rows || entry.loading) list.append(message('正在读取目录…'));
  else if (!entry.rows.length) list.append(message('空目录'));
  else {
    const q = fileFilter.trim().toLowerCase();
    const rows = q ? entry.rows.filter(r => r.name.toLowerCase().includes(q)) : entry.rows;
    if (!rows.length) {
      list.append(message(`未找到「${fileFilter.trim()}」`));
      return;
    }
    for (const row of rows) {
      const isDir = row.type === 'directory';
      const openRow = e => (isDir ? loadDirectory(currentLab, row.path) : openFile(currentLab, row, e?.shiftKey ? { newWindow: true } : {}));
      const b = button('file-row', '', `${row.path}\n双击${isDir ? '进入目录' : '打开文件'}`, () => {
        selectedFilePath = row.path;
        list.querySelectorAll('.file-row.is-selected').forEach(el => el.classList.remove('is-selected'));
        b.classList.add('is-selected');
      });
      if (selectedFilePath === row.path) b.classList.add('is-selected');
      b.addEventListener('dblclick', e => {
        e.preventDefault();
        openRow(e);
      });
      b.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          openRow(e);
        }
      });
      const ico = fileIcon(row);
      b.append(svgSpan(ico.cls, ico.svg), element('span', 'row-name', row.name));
      if (!isDir) {
        b.dataset.draggable = 'true';
        b.addEventListener('pointerdown', e => {
          if (matchMedia('(pointer: coarse)').matches) return;
          ensureDock().startExternalDrag(e, fileDoc(currentLab, row.path, currentMachine));
        });
      }
      b.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
        selectedFilePath = row.path;
        list.querySelectorAll('.file-row.is-selected').forEach(el => el.classList.remove('is-selected'));
        b.classList.add('is-selected');
        showFileContextMenu(e.clientX, e.clientY, currentLab, row);
      });
      list.append(b);
    }
  }
}

async function loadDirectory(l, path) {
  if (!l || capabilityUnavailable(l, 'contents')) return;
  const entry = directories.get(l.id) || {};
  directories.set(l.id, entry);
  const seq = entry.seq = (entry.seq || 0) + 1;
  Object.assign(entry, { path, loading: true, error: null });
  if (lab()?.id === l.id) renderFiles();
  try {
    const data = await api(resource(l.id, `directory?${new URLSearchParams({ path })}`));
    if (entry.seq !== seq) return;
    entry.rows = data.entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    entry.path = data.path;
  } catch (error) {
    if (entry.seq === seq) entry.error = error.message;
  } finally {
    if (entry.seq === seq) {
      entry.loading = false;
      if (lab()?.id === l.id) renderFiles();
      saveTab();
    }
  }
}

const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

function triggerFileUpload() {
  const l = lab();
  if (!l || isLabOfflineState(l) || capabilityUnavailable(l, 'contents')) return;
  const input = $('#file-upload-input');
  if (!input) return;
  input.value = '';
  input.click();
}

async function uploadSingleFile(targetLab, relPath, file, onProgress) {
  const totalChunks = file.size <= UPLOAD_CHUNK_BYTES ? 1 : Math.ceil(file.size / UPLOAD_CHUNK_BYTES);
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * UPLOAD_CHUNK_BYTES;
    const end = Math.min(file.size, start + UPLOAD_CHUNK_BYTES);
    const body = totalChunks === 1 ? file : file.slice(start, end);
    const qs = new URLSearchParams({ path: relPath });
    if (totalChunks > 1) qs.set('chunk', String(idx === totalChunks - 1 ? -1 : idx + 1));
    onProgress?.(idx + 1, totalChunks);
    const response = await fetch(resource(targetLab.id, `files/upload?${qs}`), {
      method: 'PUT',
      cache: 'no-store',
      body,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : `上传失败（HTTP ${response.status}）`);
  }
}

async function uploadFileList(rawFiles) {
  const targetLab = lab();
  if (!targetLab || isLabOfflineState(targetLab) || capabilityUnavailable(targetLab, 'contents')) return;
  const files = Array.from(rawFiles || []).filter(f => f && f.name);
  if (!files.length) return;
  const entry = directories.get(targetLab.id) || { path: '' };
  directories.set(targetLab.id, entry);
  if (entry.uploading) {
    toast('当前正在上传文件，请稍候');
    return;
  }
  const bad = files.find(f => !validPart(f.name));
  if (bad) {
    toast(`文件名不支持：${bad.name}`);
    return;
  }
  const dirNames = new Set((entry.rows || []).filter(r => r.type === 'directory').map(r => r.name));
  const dirConflict = files.find(f => dirNames.has(f.name));
  if (dirConflict) {
    toast(`存在同名目录：${dirConflict.name}`);
    return;
  }
  const fileNames = new Set((entry.rows || []).filter(r => r.type !== 'directory').map(r => r.name));
  const collisions = files.filter(f => fileNames.has(f.name));
  if (collisions.length) {
    const preview = collisions.slice(0, 3).map(f => f.name).join('、');
    const promptText = collisions.length === 1
      ? `当前目录已存在「${preview}」，是否覆盖上传？`
      : `当前目录已存在「${preview}」等 ${collisions.length} 个文件，是否覆盖上传？`;
    if (!confirm(promptText)) return;
  }

  const targetDir = entry.path || '';
  const statusNode = $('#file-upload-status');
  entry.uploading = true;
  renderFiles();
  let uploaded = 0;
  try {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const relPath = targetDir ? `${targetDir}/${file.name}` : file.name;
      await uploadSingleFile(targetLab, relPath, file, (chunkNo, totalChunks) => {
        if (!statusNode) return;
        const partText = totalChunks > 1 ? ` · 分片 ${chunkNo}/${totalChunks}` : '';
        statusNode.textContent = `正在上传 ${file.name} (${i + 1}/${files.length}${partText})`;
        statusNode.hidden = false;
      });
      uploaded += 1;
    }
    toast(files.length === 1 ? `已上传 ${files[0].name}` : `已上传 ${files.length} 个文件`);
  } catch (error) {
    toast(error.message || '上传失败');
  } finally {
    entry.uploading = false;
    if (statusNode) {
      statusNode.hidden = true;
      statusNode.textContent = '';
    }
    renderFiles();
    if (uploaded > 0) await loadDirectory(targetLab, targetDir);
  }
}

async function fileAction(kind) {
  $('#file-menu').open = false;
  const l = lab();
  if (!l) return;
  if (kind === 'native') {
    window.open(labNativeUrl(l), '_blank', 'noopener,noreferrer');
    return;
  }
  if (kind === 'upload') {
    triggerFileUpload();
    return;
  }
  if (capabilityUnavailable(l, 'contents')) return;
  const entry = directories.get(l.id) || { path: '' };
  if (entry.creating || entry.loading) return;
  const path = entry.path || '';
  const props = {
    python: { type: 'file', ext: '.py' },
    text: { type: 'file', ext: '.txt' },
    notebook: { type: 'notebook' },
    directory: { type: 'directory' },
  };
  entry.creating = true;
  renderFiles();
  try {
    const row = await api(resource(l.id, 'files'), 'POST', { path, ...props[kind] });
    if (row.type !== 'directory') openFile(l, row);
    await loadDirectory(l, path);
    toast(`已创建 ${row.name}`);
  } catch (error) {
    toast(error.message);
  } finally {
    entry.creating = false;
    renderFiles();
  }
}

// ---- Host Info Board ----
function statusLabel(s) {
  return { online: '在线', offline: '离线', auth_required: '需登录', error: '异常', unverified: '待探测', checking: '探测中' }[s] || '未知';
}
function observedValue(value, state) {
  if (value !== null && value !== undefined) return String(value);
  return state === 'pending' || state === 'unverified' ? '探测中' : '未知';
}

function renderHost() {
  const box = $('#host-details');
  box.replaceChildren();
  const m = machine() || machines.values().next().value || null;
  $('#host-panel-title').textContent = m ? m.display_name : '机器详情';
  const ip = observedMachineIp(m) || m?.host || '';
  $('#host-panel-sub').textContent = ip;
  $('#copy-host').disabled = !ip;
  $('#edit-machine').disabled = !m;

  if (!m) { box.append(message('接入机器后可查看硬件与探测信息。')); return; }

  const labs = m.labs || [];
  const observations = labs.map(l => l.observed || {});
  const observed = observations.filter(o => o.state === 'complete' || o.state === 'partial');
  const state = observations.some(o => o.state === 'pending' || o.state === 'unverified')
    ? 'pending' : observed.length ? 'complete' : 'unavailable';
  const hostname = observed.map(o => o.hostname).find(Boolean) || m.host || null;
  const nodes = observed.map(o => o.node_count).find(v => v != null);
  const gpus = observed.map(o => o.gpu_count).find(v => v != null);

  const metrics = element('div', 'host-metrics');
  for (const [label, val] of [['节点数', observedValue(nodes, state)], ['GPU 数', observedValue(gpus, state)]]) {
    const card = element('div', 'metric-card');
    card.append(element('span', '', label), element('strong', '', val));
    metrics.append(card);
  }

  const data = element('dl');
  for (const [key, value] of [
    ['名称', m.display_name],
    ['主机名', hostname || (state === 'pending' ? '探测中' : '未知')],
    ['IP / 地址', ip || (state === 'pending' ? '探测中' : '未知')],
    ['节点数', observedValue(nodes, state)],
    ['GPU 数', observedValue(gpus, state)],
  ]) {
    data.append(element('dt', '', key), element('dd', '', String(value)));
  }
  box.append(metrics, data, buildGpuHealthSection(m));
  if (inspectorOpen && board === 'host') {
    void loadGpuHealthForMachine(m, false);
  }

  for (const l of labs) {
    const block = element('div', 'host-lab');
    const head = element('div', 'host-lab-head');
    const pill = element('span', 'status-pill', statusLabel(l.status));
    pill.dataset.status = l.status || 'offline';
    head.append(element('strong', '', l.display_name), pill);

    const actions = element('div', 'host-lab-actions');
    actions.append(
      button('', '原生 Lab ↗', `在独立窗口打开完整原生 ${l.display_name}`, () => window.open(labNativeUrl(l), '_blank', 'noopener,noreferrer')),
      button('', '重新探测', `重新探测 ${l.display_name}`, () => reprobeLabAction(l)),
      button('', '改名', `修改 ${l.display_name} 的显示名称`, () => rename(l, m)),
      button('danger', '移除', labs.length > 1 ? `移除 ${l.display_name}` : `移除机器 ${m.display_name}`, () => (labs.length > 1 ? promptRemoveLab(m, l) : promptRemoveMachine(m))),
    );
    block.append(
      head,
      element('small', '', l.jupyter_url),
      element('small', '', l.jupyter_version ? `Jupyter Server ${l.jupyter_version}` : '已连接'),
      actions,
    );
    box.append(block);
  }
}

// ---- Bootstrap & Observation Polling ----
function applyBootstrap(result, request) {
  if (request !== bootstrapGeneration || !Array.isArray(result?.machines)) return false;
  const incoming = new Map(result.machines.map(item => [item.id, item]));
  const pendingOrder = readUiPrefs().machineOrderPending;
  const hasPending = Array.isArray(pendingOrder) && pendingOrder.length > 0;
  const orderedIds = hasPending
    ? [
        ...pendingOrder.filter(id => incoming.has(id)),
        ...Array.from(incoming.keys()).filter(id => !pendingOrder.includes(id)),
      ]
    : Array.from(incoming.keys());
  machines.clear();
  for (const id of orderedIds) {
    const item = incoming.get(id);
    if (item) machines.set(id, item);
  }
  if (hasPending) {
    api('/api/v1/machines/order', 'PUT', { machine_ids: orderedIds })
      .then(() => writeUiPrefs({ machineOrderPending: null }))
      .catch(() => {});
  }

  if (Array.isArray(result.presets)) {
    presets.clear();
    for (const p of result.presets) presets.set(p.id, p);
  }

  if (result.term_aliases && typeof result.term_aliases === 'object') {
    serverTermAliases.clear();
    for (const [k, v] of Object.entries(result.term_aliases)) {
      if (typeof v === 'string' && v) serverTermAliases.set(k, v);
    }
  }

  const pendingTermOrders = readUiPrefs().terminalOrderPending || {};
  for (const { l } of allLabs()) {
    const pendingList = Array.isArray(pendingTermOrders[l.id]) ? pendingTermOrders[l.id] : null;
    const serverList = Array.isArray(l.terminal_order) ? l.terminal_order : [];
    const effective = pendingList && pendingList.length ? pendingList : serverList;
    if (effective.length) {
      terminalOrders.set(l.id, effective.slice());
      l.terminal_order = effective.slice();
    } else {
      terminalOrders.delete(l.id);
    }
    if (pendingList && pendingList.length) {
      api(resource(l.id, 'terminals/order'), 'PUT', { names: pendingList })
        .then(() => setPendingTerminalOrder(l.id, null))
        .catch(() => {});
    }
    hydrateTerminalNameListFromLab(FOLDED_TERM_STORE, l);
    hydrateTerminalNameListFromLab(MARKED_TERM_STORE, l);
    const cache = terminals.get(l.id);
    if (Array.isArray(cache?.items)) {
      cache.items = sortTerminalItems(l.id, cache.items);
    }
  }

  if (machineId && !machines.has(machineId)) {
    machineId = machines.keys().next().value || null;
  }
  if (labId && !findLab(labId)) {
    labId = machines.get(machineId)?.labs[0]?.id || null;
  }
  for (const { l } of allLabs()) {
    if (l.status === 'offline') dock?.setLabOffline(l.id, true);
    else if (l.status === 'online' && !terminals.get(l.id)?.error) dock?.setLabOffline(l.id, false);
  }
  renderPresets();
  renderSessions();
  renderHost();
  renderFiles();
  updateWorkspaceChrome();
  dock?.refreshEmptyPanes();
  return true;
}

function scheduleObservations() {
  if (!pendingObservations()) {
    observationGeneration += 1;
    if (observationTimer !== null) clearTimeout(observationTimer);
    observationTimer = null;
    return;
  }
  if (observationTimer !== null || observationInFlight) return;
  const generation = ++observationGeneration;
  const poll = async () => {
    observationTimer = null;
    if (generation !== observationGeneration || !pendingObservations()) return;
    observationInFlight = true;
    const request = ++bootstrapGeneration;
    try {
      const result = await api('/api/v1/bootstrap');
      if (generation === observationGeneration) applyBootstrap(result, request);
    } catch {}
    finally {
      observationInFlight = false;
      if (generation === observationGeneration && pendingObservations()) {
        observationTimer = setTimeout(poll, 1500);
      } else if (pendingObservations()) {
        scheduleObservations();
      }
    }
  };
  observationTimer = setTimeout(poll, 0);
}

// ---- Dialogs & Context Menus ----
let pendingConfirmAction = null;

function openDialog(id) {
  const dialog = $(`#${id}-dialog`);
  const err = dialog.querySelector('.error');
  if (err) err.textContent = '';
  dialog.showModal();
}

function openRegistrationDialog(machineContext = null) {
  registrationMachineId = machineContext;
  openDialog('register');
}

function rename(l = null, targetMachine = machine()) {
  if (!targetMachine) return;
  $('#alias-title').textContent = l ? '修改实例名称' : '修改机器名称';
  $('#alias-form').elements.display_name.required = true;
  aliasTarget = { kind: 'entity', machine: targetMachine, lab: l };
  $('#alias-form').elements.display_name.value = (l || targetMachine).display_name;
  openDialog('alias');
}

function renameTerminal(l, name) {
  $('#alias-title').textContent = `设置终端 ${name} 备注名`;
  $('#alias-form').elements.display_name.required = false;
  aliasTarget = { kind: 'terminal', lab: l, name };
  $('#alias-form').elements.display_name.value = getTermAlias(l.id, name);
  openDialog('alias');
}

async function saveAlias(form) {
  const value = form.elements.display_name.value.trim();
  if (aliasTarget?.kind === 'desktop') {
    if (!value) throw new Error('请输入桌面名称');
    const d = desktops.find(item => item.id === aliasTarget.desktopId);
    if (d) {
      d.name = value;
      persistLocalDesktops();
      renderPresets();
      updateWorkspaceChrome();
      saveTab();
    }
    return;
  }
  if (aliasTarget?.kind === 'preset') {
    if (!value) throw new Error('请输入快照名称');
    const updated = await api(`/api/v1/presets/${encodeURIComponent(aliasTarget.preset.id)}`, 'PATCH', { name: value });
    presets.set(updated.id, updated);
    renderPresets();
    updateWorkspaceChrome();
    return;
  }
  if (aliasTarget?.kind === 'terminal') {
    const { lab: l, name } = aliasTarget;
    await api(resource(l.id, `terminals/${encodeURIComponent(name)}/alias`), 'PUT', { alias: value });
    setTermAlias(l.id, name, value);
    const tKey = docKeyTerminal(l, name);
    if (dock?.isDocOpen(tKey)) dock._ensureDoc(terminalDoc(l, name));
    dock?._render();
    dock?.refreshEmptyPanes();
    renderSessions();
    return;
  }
  const { machine: m, lab: l } = aliasTarget;
  if (!value) throw new Error('请输入显示名称');
  if (l) Object.assign(l, await api(`/api/v1/labs/${l.id}`, 'PATCH', { display_name: value }));
  else machines.set(m.id, await api(`/api/v1/machines/${m.id}`, 'PATCH', { display_name: value }));
  renderSessions();
  renderHost();
  updateWorkspaceChrome();
}

async function register(form) {
  bootstrapGeneration += 1;
  const data = { jupyter_url: form.elements.jupyter_url.value.trim() };
  if (registrationMachineId) data.machine_id = registrationMachineId;
  const result = await api('/api/v1/register', 'POST', data);
  form.reset();
  registrationMachineId = null;
  const m = result.machine;
  machines.set(m.id, m);
  setContextLab(m.id, result.lab_id, true);
  const addedLab = m.labs.find(item => item.id === result.lab_id) || m.labs[0];
  if (addedLab) {
    fetchTerminals(addedLab);
    if (inspectorOpen && board === 'files') loadDirectory(addedLab, '');
  }
  scheduleObservations();
  toast(`已接入 ${m.display_name}`);
}

function openConfirmDialog({ title, body, submitLabel = '确认', extraLabel = '', extraDefault = false, onConfirm }) {
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = body;
  $('#confirm-submit').textContent = submitLabel;
  const extraWrap = $('#confirm-extra-wrap');
  const extraBox = $('#confirm-extra');
  if (extraLabel) {
    $('#confirm-extra-label').textContent = extraLabel;
    extraBox.checked = Boolean(extraDefault);
    extraWrap.hidden = false;
  } else {
    extraBox.checked = false;
    extraWrap.hidden = true;
  }
  pendingConfirmAction = onConfirm;
  openDialog('confirm');
}

async function runConfirm() {
  if (!pendingConfirmAction) return;
  const extra = !$('#confirm-extra-wrap').hidden && $('#confirm-extra').checked;
  await pendingConfirmAction(extra);
}

for (const [id, save] of [['register', register], ['preset', savePresetFromDialog], ['alias', saveAlias], ['confirm', runConfirm]]) {
  const dialog = $(`#${id}-dialog`), form = $(`#${id}-form`);
  const submit = form.querySelector('[type=submit]');
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const prevLabel = submit.textContent;
    submit.disabled = true;
    submit.textContent = '执行中…';
    form.querySelector('.error').textContent = '';
    try { await save(form); dialog.close(); }
    catch (error) { form.querySelector('.error').textContent = error.message; }
    finally {
      submit.disabled = false;
      submit.textContent = prevLabel;
    }
  };
  dialog.onclose = () => {
    form.reset();
    if (id === 'register') registrationMachineId = null;
    if (id === 'confirm') pendingConfirmAction = null;
  };
  dialog.querySelectorAll('[data-close]').forEach(b => b.onclick = () => dialog.close());
}

const copyDialog = $('#copy-dialog');
let copyDialogTimer = 0;

function showCopyFallback(value, label) {
  const input = $('#copy-value');
  $('#copy-title').textContent = `复制${label}`;
  input.value = value;
  clearTimeout(copyDialogTimer);
  copyDialog.classList.remove('is-closing');
  if (!copyDialog.open) copyDialog.showModal();
  requestAnimationFrame(() => { input.focus(); input.select(); });
}

function closeCopyDialog() {
  if (!copyDialog.open || copyDialog.classList.contains('is-closing')) return;
  copyDialog.classList.add('is-closing');
  copyDialogTimer = setTimeout(() => {
    copyDialog.classList.remove('is-closing');
    copyDialog.close();
  }, 150);
}

async function copyText(value, label = '内容') {
  if (!value) return;
  try { await navigator.clipboard.writeText(value); toast(`已复制${label}`); }
  catch { showCopyFallback(value, label); }
}

copyDialog.addEventListener('click', e => {
  const r = copyDialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeCopyDialog();
});
copyDialog.addEventListener('cancel', e => { e.preventDefault(); closeCopyDialog(); });
copyDialog.querySelector('[data-close]').onclick = closeCopyDialog;

async function reconnectMachineLab(l, m = machines.get(l?.machine_id)) {
  if (!l || reconnectingLabs.has(l.id)) return;
  const label = labBadgeName(m, l);
  reconnectingLabs.add(l.id);
  renderSessions();
  try {
    try {
      const probed = await api(resource(l.id, 'probe'), 'POST');
      if (probed && typeof probed === 'object') Object.assign(l, probed);
    } catch {}
    await fetchTerminals(l);
    const cache = terminals.get(l.id);
    if (!cache?.error && l.status !== 'offline' && l.status !== 'auth_required') {
      l.status = 'online';
      const liveNames = Array.isArray(cache?.items) ? new Set(cache.items.map(it => it.name)) : null;
      dock?.setLabOffline(l.id, false, liveNames);
      toast(`已重连「${label}」`);
      scheduleObservations();
    } else {
      l.status = 'offline';
      dock?.setLabOffline(l.id, true);
      toast(`「${label}」仍处于下线状态`);
    }
  } finally {
    reconnectingLabs.delete(l.id);
    renderSessions();
    renderHost();
    updateWorkspaceChrome();
  }
}

async function reprobeLabAction(l) {
  await reconnectMachineLab(l);
}

function promptRemoveLab(m, l) {
  if (!m || !l) return;
  const isLastLab = (m.labs || []).length <= 1;
  openConfirmDialog({
    title: `移除「${l.display_name}」`,
    body: `确定从工作台断开并移除「${l.display_name}」？已打开的对应终端窗口将一并移除，远端进程本身不会退出。`,
    submitLabel: '确认移除',
    extraLabel: isLastLab ? `同时移除机器「${m.display_name}」` : '',
    extraDefault: isLastLab,
    onConfirm: async removeEmptyMachine => {
      await api(`/api/v1/labs/${encodeURIComponent(l.id)}`, 'DELETE');
      m.labs = m.labs.filter(item => item.id !== l.id);
      dock?.forgetLab(l.id);
      purgeLabFromDesktops(l.id);
      terminals.delete(l.id);
      directories.delete(l.id);
      if (removeEmptyMachine && m.labs.length === 0) {
        await api(`/api/v1/machines/${encodeURIComponent(m.id)}`, 'DELETE');
        machines.delete(m.id);
      }
      const nextM = machines.has(machineId) ? machineId : (machines.keys().next().value || null);
      setContextLab(nextM, undefined, true);
      renderPresets();
      toast(`已移除 ${l.display_name}`);
    },
  });
}

function promptRemoveMachine(m) {
  const isMultiLab = (m.labs || []).length > 1;
  openConfirmDialog({
    title: `移除机器「${m.display_name}」`,
    body: isMultiLab
      ? `确定移除机器「${m.display_name}」及其所有实例登记？已打开的对应终端窗口将一并移除，远端进程不会退出。`
      : `确定从工作台移除机器「${m.display_name}」？已打开的对应终端窗口将一并移除，远端进程不会退出。`,
    submitLabel: '移除机器',
    onConfirm: async () => {
      await api(`/api/v1/machines/${encodeURIComponent(m.id)}`, 'DELETE');
      for (const l of m.labs || []) {
        dock?.forgetLab(l.id);
        purgeLabFromDesktops(l.id);
        terminals.delete(l.id);
        directories.delete(l.id);
      }
      machines.delete(m.id);
      setContextLab(machines.keys().next().value || null, undefined, true);
      renderPresets();
      toast(`已移除机器 ${m.display_name}`);
    },
  });
}

function promptKillTerminal(l, name) {
  openConfirmDialog({
    title: `销毁终端 ${name}`,
    body: `确定彻底结束远端「${terminalLabel(l.id, name)}」及其中的运行进程？此操作不可撤销。`,
    submitLabel: '销毁终端',
    onConfirm: async () => {
      // Close and dispose the local terminal widget FIRST so its WebSocket auto-reconnect
      // can never race against DELETE and cause Jupyter NamedTermManager to resurrect the terminal!
      dock?.closeDoc(docKeyTerminal(l, name), { destroyFrame: true });
      await api(resource(l.id, `terminals/${encodeURIComponent(name)}`), 'DELETE');
      jlxOpenedTerminals.delete(`${l.id}:${name}`);
      removeTermAlias(l.id, name);
      if (terminalOrders.has(l.id)) {
        terminalOrders.set(l.id, terminalOrders.get(l.id).filter(n => n !== name));
      }
      if (Array.isArray(l.terminal_order)) l.terminal_order = l.terminal_order.filter(n => n !== name);
      const cache = terminals.get(l.id);
      if (cache?.items) cache.items = cache.items.filter(item => item.name !== name);
      if (Array.isArray(l.cached_terminals)) l.cached_terminals = l.cached_terminals.filter(item => item.name !== name);
      removeFoldedTerminalNames(l.id, [name], { sync: false });
      removeMarkedTerminalNames(l.id, [name], { sync: false });
      renderSessions();
      dock?.refreshEmptyPanes();
      saveTab();
      await fetchTerminals(l);
      const stillAlive = (terminals.get(l.id)?.items || []).some(item => item.name === name);
      toast(
        stillAlive
          ? `终端 ${name} 仍有残留子进程占用 PTY（Jupyter 未释放该条目）`
          : `已销毁终端 ${name}`,
      );
    },
  });
}

async function runBatchCleanTerminals(l, names, { folded = false } = {}) {
  const cleaningMap = folded ? cleaningFoldedTerminals : cleaningBgTerminals;
  const expandedSet = folded ? expandedFoldedTerminals : expandedBgTerminals;
  if (!names.length || cleaningMap.has(l.id)) return;
  const total = names.length;
  expandedSet.delete(l.id);
  cleaningMap.set(l.id, { done: 0, total });
  renderSessions();
  toast(folded ? `正在后台并发清理 ${total} 个折叠终端…` : `正在后台并发清理 ${total} 个历史终端…`);

  let ok = 0;
  let failed = 0;
  const CHUNK = 12;
  try {
    for (let offset = 0; offset < names.length; offset += CHUNK) {
      const slice = names.slice(offset, offset + CHUNK);
      let deletedNames = [];
      try {
        const res = await api(resource(l.id, 'terminals/batch-delete'), 'POST', { names: slice });
        deletedNames = Array.isArray(res?.deleted) ? res.deleted : [];
        ok += Number.isFinite(res?.deleted_count) ? res.deleted_count : deletedNames.length;
        failed += Number.isFinite(res?.failed_count) ? res.failed_count : (slice.length - deletedNames.length);
      } catch {
        // Fallback to throttled single DELETEs (4 at a time) if batch endpoint fails
        for (let i = 0; i < slice.length; i += 4) {
          const results = await Promise.allSettled(
            slice.slice(i, i + 4).map(n => api(resource(l.id, `terminals/${encodeURIComponent(n)}`), 'DELETE').then(() => n)),
          );
          for (const r of results) {
            if (r.status === 'fulfilled') { deletedNames.push(r.value); ok++; }
            else failed++;
          }
        }
      }
      const deletedSet = new Set(deletedNames);
      if (deletedSet.size) removeTermAliases(l.id, deletedSet);
      for (const n of deletedSet) {
        dock?.closeDoc(docKeyTerminal(l, n), { destroyFrame: true, silent: true });
        jlxOpenedTerminals.delete(`${l.id}:${n}`);
      }
      const cache = terminals.get(l.id);
      if (deletedSet.size) {
        if (terminalOrders.has(l.id)) {
          terminalOrders.set(l.id, terminalOrders.get(l.id).filter(n => !deletedSet.has(n)));
        }
        if (Array.isArray(l.terminal_order)) l.terminal_order = l.terminal_order.filter(n => !deletedSet.has(n));
      }
      if (cache?.items && deletedSet.size) {
        cache.items = cache.items.filter(item => !deletedSet.has(item.name));
      }
      if (Array.isArray(l.cached_terminals) && deletedSet.size) {
        l.cached_terminals = l.cached_terminals.filter(item => !deletedSet.has(item.name));
      }
      if (deletedSet.size) removeFoldedTerminalNames(l.id, deletedSet, { sync: false });
      if (deletedSet.size) removeMarkedTerminalNames(l.id, deletedSet, { sync: false });
      cleaningMap.set(l.id, { done: Math.min(total, offset + slice.length), total });
      renderSessions();
    }
  } finally {
    cleaningMap.delete(l.id);
    dock?._render();
    dock?.refreshEmptyPanes();
    await fetchTerminals(l);
    renderSessions();
    const liveAfter = new Set((terminals.get(l.id)?.items || []).map(item => item.name));
    const stillStuck = names.filter(n => liveAfter.has(n)).length;
    const actualRemoved = Math.max(0, names.length - stillStuck);
    if (stillStuck > 0 && failed === 0) {
      toast(
        actualRemoved > 0
          ? `已清理 ${actualRemoved} 个；另有 ${stillStuck} 个被残留子进程占用 PTY，需重启该机 JupyterLab 清除`
          : `${stillStuck} 个终端被远端残留子进程占用 PTY（Jupyter 已回 204 但未释放），需重启该机 JupyterLab 清除`,
      );
    } else {
      const suffix = folded ? '折叠终端' : '后台终端';
      toast(failed > 0 ? `已清理 ${actualRemoved} 个${suffix}（${failed} 个未能结束）` : `已清理 ${actualRemoved} 个${suffix}`);
    }
  }
}

function promptBatchCleanTerminals(l, bgList) {
  if (!bgList?.length || cleaningBgTerminals.has(l.id)) return;
  const names = bgList.map(item => item.name);
  openConfirmDialog({
    title: `批量清理 ${names.length} 个后台终端`,
    body: `确定结束「${l.display_name}」上未打开的 ${names.length} 个后台历史终端？当前活跃终端不受影响。`,
    submitLabel: `清理 ${names.length} 个`,
    onConfirm: async () => {
      // Return immediately so the dialog closes at 0ms while concurrent cleanup streams progress in sidebar!
      void runBatchCleanTerminals(l, names);
    },
  });
}

function promptBatchCleanFoldedTerminals(l, foldedList) {
  if (!foldedList?.length || cleaningFoldedTerminals.has(l.id)) return;
  const names = foldedList.map(item => item.name);
  openConfirmDialog({
    title: `批量清理 ${names.length} 个折叠终端`,
    body: `确定结束「${l.display_name}」上已折叠的 ${names.length} 个终端？若其中有已打开的终端窗口，也会一并关闭。`,
    submitLabel: `清理 ${names.length} 个`,
    onConfirm: async () => {
      void runBatchCleanTerminals(l, names, { folded: true });
    },
  });
}

// ---- Global Right-Click Menus ----
let ctxActiveRow = null;

function clearAppContextHighlight() {
  if (ctxActiveRow) {
    ctxActiveRow.classList.remove('ctx-active');
    ctxActiveRow = null;
  }
}

function hideAppContextMenu() {
  const menu = $('#app-ctx-menu');
  if (menu) menu.hidden = true;
  clearAppContextHighlight();
}

function showAppContextMenu(x, y, title, entries) {
  window.dispatchEvent(new CustomEvent('jlx:contextmenu', { detail: { source: 'app' } }));
  clearAppContextHighlight();
  const menu = $('#app-ctx-menu');
  if (menu) menu.hidden = true;
  const hit = typeof x === 'number' && typeof y === 'number'
    ? document.elementFromPoint(x, y)?.closest?.('.session-row, .file-row, .lab-head')
    : null;
  if (hit) {
    ctxActiveRow = hit;
    hit.classList.add('ctx-active');
  }
  menu.replaceChildren();
  if (title) menu.append(element('div', 'app-ctx-head', title));
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.sep) { menu.append(element('hr', 'app-ctx-sep')); continue; }
    const btn = element('button', `app-ctx-item${entry.danger ? ' danger' : ''}`);
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.disabled = Boolean(entry.disabled);
    btn.append(svgSpan('app-ctx-ico', SVG[entry.icon] || SVG.file), element('span', 'app-ctx-label', entry.label));
    btn.onclick = () => { hideAppContextMenu(); entry.action?.(); };
    menu.append(btn);
  }
  menu.hidden = false;
  const mw = menu.offsetWidth || 224;
  const mh = menu.offsetHeight || 260;
  const left = (x + mw + 8 <= window.innerWidth) ? Math.max(8, x) : Math.max(8, x - mw);
  const top = (y + mh + 8 <= window.innerHeight) ? Math.max(8, y) : Math.max(8, y - mh);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function showPresetContextMenu(x, y, p) {
  const canOverwrite = (dock?.openWindowCount || 0) > 0;
  showAppContextMenu(x, y, p.name, [
    { label: '打开组合', icon: 'preset', action: () => activatePreset(p) },
    {
      label: '更新为当前布局',
      icon: 'refresh',
      disabled: !canOverwrite,
      action: async () => {
        const payload = ensureDock().exportPresetPayload();
        const updated = await api(`/api/v1/presets/${encodeURIComponent(p.id)}`, 'PATCH', payload);
        presets.set(updated.id, updated);
        activePresetId = updated.id;
        renderPresets();
        toast(`已更新组合「${p.name}」`);
      },
    },
    { sep: true },
    { label: '删除组合', icon: 'trash', danger: true, action: () => promptDeletePreset(p) },
  ]);
}

function showLabContextMenu(x, y, m, l) {
  const openCount = dock?.openDocsCountForLab(l.id) || 0;
  const termDisabled = creatingTerminal.has(l.id) || capabilityUnavailable(l, 'terminals');
  const multiLab = (m.labs || []).length > 1;
  showAppContextMenu(x, y, labBadgeName(m, l), [
    { label: '新建终端至当前窗口', icon: 'terminal', disabled: termDisabled, action: () => createTerminal(l) },
    { label: '新建终端至新窗口', icon: 'workspace', disabled: termDisabled, action: () => createTerminal(l, { newWindow: true }) },
    { label: '打开原生 Lab ↗', icon: 'external', action: () => window.open(labNativeUrl(l), '_blank', 'noopener,noreferrer') },
    { label: '文件浏览', icon: 'folder', action: () => { setContextLab(m.id, l.id); setInspector('files', true); } },
    { label: '机器详情', icon: 'workspace', action: () => { setContextLab(m.id, l.id); setInspector('host', true); } },
    { sep: true },
    { label: '刷新状态', icon: 'refresh', action: () => reprobeLabAction(l) },
    { label: '重命名机器', icon: 'edit', action: () => rename(null, m) },
    ...(multiLab ? [{ label: '重命名实例', icon: 'edit', action: () => rename(l, m) }] : []),
    { label: '接入新实例', icon: 'plus', action: () => openRegistrationDialog(m.id) },
    { label: '复制地址', icon: 'copy', action: () => copyText(observedMachineIp(m) || m.host || l.jupyter_url, '地址') },
    { sep: true },
    {
      label: `关闭窗口 (${openCount})`,
      icon: 'close',
      disabled: openCount === 0,
      action: () => {
        const closed = dock?.closeLabDocs(l.id, false) || 0;
        if (closed) toast(`已关闭 ${closed} 个窗口`);
      },
    },
    multiLab
      ? { label: '移除此实例', icon: 'trash', danger: true, action: () => promptRemoveLab(m, l) }
      : { label: '移除机器', icon: 'trash', danger: true, action: () => promptRemoveMachine(m) },
  ]);
}

function showMachineContextMenu(x, y, m) {
  showAppContextMenu(x, y, m.display_name, [
    { label: '接入实例', icon: 'plus', action: () => openRegistrationDialog(m.id) },
    { label: '重命名', icon: 'edit', action: () => rename(null, m) },
    { sep: true },
    { label: '移除机器', icon: 'trash', danger: true, action: () => promptRemoveMachine(m) },
  ]);
}

function showTerminalContextMenu(x, y, m, l, name) {
  const doc = terminalDoc(l, name, m);
  const loc = dock?.findDocLocation(doc.key) || null;
  const isOpen = Boolean(loc);
  const activeSlot = dock?.activePane ?? 0;
  const canMoveToCurrent = Boolean(loc && loc.slot !== activeSlot);
  const canMoveToNew = Boolean(loc && (dock?._slots[loc.slot]?.tabs.length || 0) > 1 && (dock?.openWindowCount || 0) < 6);

  const closeMob = () => { if (matchMedia('(max-width: 680px)').matches) closeDrawers(); };
  const placementEntries = !isOpen
    ? [
        { label: '新建至当前窗口', icon: 'terminal', action: () => { activePresetId = null; setContextLab(m.id, l.id); openTerminal(l, name, { stack: true }); renderPresets(); closeMob(); } },
        { label: '新建至新窗口', icon: 'workspace', action: () => { activePresetId = null; setContextLab(m.id, l.id); openTerminal(l, name, { newWindow: true }); renderPresets(); closeMob(); } },
      ]
    : [
        { label: '移动至当前窗口', icon: 'stack', disabled: !canMoveToCurrent, action: () => { activePresetId = null; setContextLab(m.id, l.id); openTerminal(l, name, { stack: true, slot: activeSlot }); renderPresets(); closeMob(); } },
        { label: '移动至新窗口', icon: 'workspace', disabled: !canMoveToNew, action: () => { activePresetId = null; setContextLab(m.id, l.id); openTerminal(l, name, { newWindow: true }); renderPresets(); closeMob(); } },
      ];

  showAppContextMenu(x, y, `${terminalLabel(l.id, name)} · ${m.display_name}`, [
    ...placementEntries,
    { sep: true },
    { label: '重命名', icon: 'edit', action: () => renameTerminal(l, name) },
    { label: '独立页打开 ↗', icon: 'external', action: () => window.open(doc.url, '_blank', 'noopener,noreferrer') },
    { sep: true },
    ...(isOpen ? [{
      label: '关闭窗口',
      icon: 'close',
      action: () => { dock?.closeDoc(doc.key); saveTab(); },
    }] : []),
    { label: '销毁终端', icon: 'trash', danger: true, disabled: isLabOfflineState(l), action: () => promptKillTerminal(l, name) },
  ]);
}

function showFileContextMenu(x, y, l, row) {
  const m = machines.get(l.machine_id);
  if (row.type === 'directory') {
    showAppContextMenu(x, y, row.name, [
      { label: '打开目录', icon: 'folder', action: () => loadDirectory(l, row.path) },
      { label: '复制路径', icon: 'copy', action: () => copyText(row.path, '路径') },
    ]);
    return;
  }
  const doc = fileDoc(l, row.path, m);
  const loc = dock?.findDocLocation(doc.key) || null;
  const isOpen = Boolean(loc);
  const activeSlot = dock?.activePane ?? 0;
  const canMoveToCurrent = Boolean(loc && loc.slot !== activeSlot);
  const canMoveToNew = Boolean(loc && (dock?._slots[loc.slot]?.tabs.length || 0) > 1 && (dock?.openWindowCount || 0) < 6);
  const fIcon = row.name.endsWith('.ipynb') ? 'notebook' : 'file';
  const nativeTreeUrl = labNativeUrl(l, row.path);
  showAppContextMenu(x, y, row.name, [
    ...(!isOpen
      ? [
          { label: '新建至当前窗口', icon: fIcon, action: () => openFile(l, row, { stack: true }) },
          { label: '新建至新窗口', icon: 'workspace', action: () => openFile(l, row, { newWindow: true }) },
        ]
      : [
          { label: '移动至当前窗口', icon: 'stack', disabled: !canMoveToCurrent, action: () => openFile(l, row, { stack: true, slot: activeSlot }) },
          { label: '移动至新窗口', icon: 'workspace', disabled: !canMoveToNew, action: () => openFile(l, row, { newWindow: true }) },
        ]),
    { sep: true },
    { label: '原生 Lab 打开 ↗', icon: 'external', action: () => window.open(nativeTreeUrl, '_blank', 'noopener,noreferrer') },
    { label: '复制路径', icon: 'copy', action: () => copyText(row.path, '文件路径') },
    ...(isOpen ? [
      { sep: true },
      { label: '关闭窗口', icon: 'close', action: () => dock?.closeDoc(doc.key) },
    ] : []),
  ]);
}

// ---- Event Listeners & Shortcuts ----
document.addEventListener('pointerdown', e => {
  const menu = $('#app-ctx-menu');
  if (menu && !menu.hidden && !menu.contains(e.target)) hideAppContextMenu();
  if (!e.target.closest?.('.tb-drop-wrap')) closeToolbarPopovers();
});
window.addEventListener('blur', () => { hideAppContextMenu(); closeToolbarPopovers(); });
window.addEventListener('resize', () => {
  hideAppContextMenu();
  closeToolbarPopovers();
  if (inspectorOpen && board === 'host') applyCfgDockHeight();
});
window.addEventListener('jlx:contextmenu', e => {
  closeToolbarPopovers();
  if (e.detail?.source !== 'app') hideAppContextMenu();
});

$('#add-machine').onclick = () => openRegistrationDialog();

const settingsDialog = $('#settings-dialog');
$('#settings-btn').onclick = () => {
  syncSettingsDialogUi();
  settingsDialog.showModal();
};
settingsDialog.querySelectorAll('[data-close]').forEach(b => b.onclick = () => settingsDialog.close());
$('#set-font-dec').onclick = () => updateTermSettings({ fontSize: getTermSettings().fontSize - 1 });
$('#set-font-inc').onclick = () => updateTermSettings({ fontSize: getTermSettings().fontSize + 1 });
$('#set-font-family').onchange = e => updateTermSettings({ fontFamilyId: e.target.value });
$('#set-line-height').onchange = e => updateTermSettings({ lineHeight: Number(e.target.value) });
$('#set-cursor-style').onchange = e => updateTermSettings({ cursorStyle: e.target.value });
$('#set-scrollback').onchange = e => updateTermSettings({ scrollback: Number(e.target.value) });
$('#set-cursor-blink').onchange = e => updateTermSettings({ cursorBlink: e.target.checked });
$('#set-copy-on-select').onchange = e => updateTermSettings({ copyOnSelect: e.target.checked });
$('#set-canvas-renderer').onchange = e => updateTermSettings({ canvasRenderer: e.target.checked });
$('#settings-reset').onclick = () => {
  const isMobile = matchMedia('(max-width: 640px)').matches;
  updateTermSettings({ ...DEFAULT_TERM_SETTINGS, fontSize: isMobile ? 13 : DEFAULT_TERM_FONT });
};

$('#snapshot-menu-btn').onclick = () => toggleToolbarPopover('snapshot');
$('#desktop-menu-btn').onclick = () => toggleToolbarPopover('desktop');
$('#edit-machine').onclick = () => rename();
$('#show-files').onclick = () => setInspector('files');
$('#show-host').onclick = () => setInspector('host');
$('#close-inspector-files').onclick = () => setInspector('files', false);
$('#close-inspector-host').onclick = () => setInspector('host', false);

$('#theme-toggle').onclick = () => {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.classList.add('theme-switching');
  root.dataset.theme = next;
  void root.offsetWidth;
  requestAnimationFrame(() => root.classList.remove('theme-switching'));
  writeUiPrefs({ theme: next });
};

$('#collapse-left').onclick = () => {
  $('#shell').classList.add('left-collapsed');
  writeUiPrefs({ leftCollapsed: true });
};
$('#expand-left').onclick = () => {
  const shell = $('#shell');
  if (matchMedia('(max-width: 680px)').matches) {
    openMobileView('sessions');
  } else {
    shell.classList.remove('left-collapsed');
    writeUiPrefs({ leftCollapsed: false });
  }
};
$('#drawer-scrim').onclick = closeDrawers;

for (const btn of document.querySelectorAll('#mobile-nav button')) {
  btn.onclick = () => openMobileView(btn.dataset.mobileTab);
}

$('#file-filter').addEventListener('input', e => {
  fileFilter = e.target.value;
  renderFiles();
});
$('#file-list').addEventListener('contextmenu', e => {
  if (e.target.closest('.file-row')) return;
  const l = lab();
  if (!l || capabilityUnavailable(l, 'contents')) return;
  e.preventDefault();
  const p = directories.get(l.id)?.path || '';
  showAppContextMenu(e.clientX, e.clientY, `目录 · /${p}`, [
    { label: '新建 Python 文件', icon: 'python', action: () => fileAction('python') },
    { label: '新建 Notebook', icon: 'notebook', action: () => fileAction('notebook') },
    { label: '新建文本文件', icon: 'file', action: () => fileAction('text') },
    { label: '新建文件夹', icon: 'folder', action: () => fileAction('directory') },
    { sep: true },
    { label: '上传文件…', icon: 'upload', action: triggerFileUpload },
    { label: '刷新目录', icon: 'refresh', action: () => loadDirectory(l, p) },
    { sep: true },
    { label: '复制目录所在路径', icon: 'copy', action: () => copyText(p || '/', '目录路径') },
  ]);
});

$('#copy-host').onclick = () => copyText(observedMachineIp(machine()) || machine()?.host, '机器地址');
$('#refresh-sessions').onclick = () => { void refreshAllMachinesAction(); };
$('#refresh-files').onclick = () => { if (lab()) loadDirectory(lab(), directories.get(lab().id)?.path || ''); };
$('#upload-files').onclick = triggerFileUpload;
$('#file-upload-input').addEventListener('change', e => {
  const files = e.target.files;
  if (files?.length) uploadFileList(files);
});
(() => {
  const boardEl = $('#files-board');
  let dragDepth = 0;
  const hasOsFiles = e => Array.from(e.dataTransfer?.types || []).includes('Files');
  const canDropUpload = e => hasOsFiles(e) && (() => {
    const l = lab();
    return Boolean(l && !isLabOfflineState(l) && !capabilityUnavailable(l, 'contents'));
  })();
  boardEl.addEventListener('dragenter', e => {
    if (!canDropUpload(e)) return;
    e.preventDefault();
    dragDepth += 1;
    boardEl.classList.add('is-drop-target');
  });
  boardEl.addEventListener('dragover', e => {
    if (!canDropUpload(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  boardEl.addEventListener('dragleave', e => {
    if (!hasOsFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) boardEl.classList.remove('is-drop-target');
  });
  boardEl.addEventListener('drop', e => {
    dragDepth = 0;
    boardEl.classList.remove('is-drop-target');
    if (!canDropUpload(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const items = Array.from(e.dataTransfer?.items || []);
    if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
      toast('暂不支持直接拖拽文件夹，请上传文件');
      return;
    }
    uploadFileList(e.dataTransfer?.files);
  });
})();
$('#parent-folder').onclick = () => {
  const l = lab();
  if (!l) return;
  const p = directories.get(l.id)?.path || '';
  loadDirectory(l, p.split('/').slice(0, -1).join('/'));
};
for (const b of document.querySelectorAll('#file-menu button')) b.onclick = () => fileAction(b.dataset.kind);

window.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    const menu = $('#app-ctx-menu');
    if (menu && !menu.hidden) hideAppContextMenu();
    closeToolbarPopovers();
    if ($('#shell').classList.contains('sessions-open') || $('#shell').classList.contains('board-open')) {
      closeDrawers();
    }
  }
  // Never hijack ANY keyboard combinations (Alt+B, Alt+W, Alt+1..6, etc.) when focus is inside a terminal or text field!
  if (event.target?.closest?.('.jlt-widget, .xterm, input, textarea, [contenteditable="true"]')) return;
  if (!event.altKey || event.ctrlKey || event.metaKey) return;
  if (['1', '2', '3', '4', '5', '6'].includes(event.key) && dock) {
    const idx = Number(event.key) - 1;
    if (idx < dock._count) { event.preventDefault(); dock._activate(idx); }
  } else if (event.key.toLowerCase() === 'm' && dock) {
    event.preventDefault();
    dock.toggleZoom();
  } else if (event.key.toLowerCase() === 'p' && dock) {
    event.preventDefault();
    dock.togglePinPane();
  } else if (event.key.toLowerCase() === 'w' && dock?.activeKey) {
    event.preventDefault();
    dock.closeDoc(dock.activeKey);
  } else if (event.key.toLowerCase() === 'b') {
    event.preventDefault();
    if ($('#shell').classList.contains('left-collapsed')) $('#expand-left').click();
    else $('#collapse-left').click();
  }
});

setupSidebarResizer('#resize-left', 'left', '--left-width', 'leftWidth', 210, 400, 264);
setupSidebarResizer('#resize-right', 'right', '--right-width', 'rightWidth', 220, 460, 284);

// ---- Configure Git-Version Sync Matrix & Mailbox (Sidebar Bottom 1/4) ----
const cfgState = {
  loading: false,
  summary: null,
  stagedSourceId: null,
  dragSourceId: null,
  activeJob: null,
  pollTimer: 0,
  justInstalled: new Map(), // machineId -> timeoutId
  pendingConflictReq: null,
};

function cfgFormatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return `${Math.floor(diff / 86400)}天前`;
}

function cfgTileSubLabel(item, syncState) {
  if (cfgState.justInstalled.has(item.machine_id)) return '✓ 已安装';
  if (syncState === 'uploading') return '上传 BOS…';
  if (syncState === 'pending') return '等待中…';
  if (syncState === 'installing') return '安装中…';
  if (syncState === 'failed') return '✗ 失败';
  if (syncState === 'skipped') return '已跳过';
  if (item.state === 'offline') return '离线';
  if (item.state === 'error') return '检测失败';
  if (item.state === 'missing') return '无目录';
  if (item.state === 'uninitialized') return '未建版';
  if (item.state === 'dirty') return item.git_short ? `*已改 ${item.git_short}` : '*已改';
  if (item.state === 'latest') return item.git_short ? `最新 ${item.git_short}` : '最新';
  if (item.state === 'old') return item.git_short ? `old ${item.git_short}` : 'old';
  return '待检测';
}

function cfgTileTooltip(item, jobTarget, jobSource) {
  const lines = [`${item.display_name}`];
  if (item.git_short) {
    lines.push(`Git 版本：${item.git_short}${item.commit_time ? `（${cfgFormatRelativeTime(item.commit_time)}）` : ''}`);
  }
  if (item.commit_subject) lines.push(`提交：${item.commit_subject}`);
  if (item.dirty && item.dirty_files?.length) {
    lines.push(`未提交改动：${item.dirty_files.slice(0, 6).join(', ')}`);
  }
  if (item.error) lines.push(`状态：${item.error}`);
  if (jobSource?.message) lines.push(`源机：${jobSource.message}`);
  if (jobTarget?.message) lines.push(`同步：${jobTarget.message}`);
  if (item.reachable && item.dir_exists) {
    lines.push('拖动到另一台机：点对点发送并安装');
    lines.push('拖动到下方信箱：准备广播到全部机器');
  }
  return lines.join('\n');
}

function markTileJustInstalled(machineId) {
  const prev = cfgState.justInstalled.get(machineId);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    cfgState.justInstalled.delete(machineId);
    renderConfigureSync();
  }, 2600);
  cfgState.justInstalled.set(machineId, timer);
}

function cfgItemsList() {
  if (cfgState.summary?.machines?.length) return cfgState.summary.machines;
  return [...machines.values()].map(m => ({
    machine_id: m.id,
    display_name: m.display_name,
    reachable: m.status === 'online',
    offline: m.status !== 'online',
    state: m.status === 'online' ? 'uninitialized' : 'offline',
    dir_exists: false,
    dirty: false,
    dirty_files: [],
    git_short: null,
  }));
}

function cfgWgetCommand() {
  const uri = String(cfgState.summary?.bos_uri || '').trim();
  if (!uri) return '';
  const match = /^bos:\/\/([^/]+)\/(.+)$/.exec(uri);
  const url = match ? `https://bj.bcebos.com/v1/${match[1]}/${match[2]}` : uri;
  return `wget ${url}`;
}

function cfgAllLatest(items) {
  if (!machines.size || !items.length) return false;
  const onlineItems = items.filter(it => !it.offline && it.state !== 'offline');
  if (!onlineItems.length) return false;
  return onlineItems.every(it => it.state === 'latest');
}

function renderConfigureSync() {
  const matrix = $('#cfg-matrix');
  const metaEl = $('#cfg-meta');
  const dropLatestBtn = $('#cfg-drop-latest');
  const wgetBtn = $('#cfg-wget');
  const wgetWrap = $('#cfg-wget-wrap');
  const mailbox = $('#cfg-mailbox');
  const emptyBox = $('#cfg-mailbox-empty');
  const readyBox = $('#cfg-mailbox-ready');
  const stagedNameEl = $('#cfg-staged-name');
  const stagedVerEl = $('#cfg-staged-ver');
  const sendAllBtn = $('#cfg-send-all');
  if (!matrix || !mailbox) return;

  const items = cfgItemsList();
  const job = cfgState.activeJob;
  const jobRunning = Boolean(job && job.phase !== 'done' && job.phase !== 'failed');

  if (cfgState.loading && !cfgState.summary) {
    metaEl.textContent = '检测中…';
  } else if (jobRunning) {
    const doneCnt = Object.values(job.targets || {}).filter(t => t.state === 'success' || t.state === 'skipped' || t.state === 'failed').length;
    const totalCnt = Object.keys(job.targets || {}).length;
    metaEl.textContent = job.phase === 'uploading_bos' ? '上传 BOS…' : `分发 ${doneCnt}/${totalCnt}`;
  } else if (cfgState.summary?.latest_short) {
    const oldCnt = items.filter(it => it.state === 'old').length;
    const dirtyCnt = items.filter(it => it.state === 'dirty').length;
    if (dirtyCnt) metaEl.textContent = `${cfgState.summary.latest_short} · ${dirtyCnt}台已改`;
    else if (oldCnt) metaEl.textContent = `${cfgState.summary.latest_short} · ${oldCnt}台旧版`;
    else metaEl.textContent = `${cfgState.summary.latest_short} · 已对齐`;
  } else {
    metaEl.textContent = items.length ? '未建版' : '无机器';
  }

  const recId = cfgState.summary?.recommended_source_id || items.find(it => it.reachable && it.dir_exists)?.machine_id || null;
  dropLatestBtn.disabled = jobRunning || !recId;
  const hasBosUri = Boolean(cfgWgetCommand());
  const allLatest = cfgAllLatest(items);
  const canWget = !jobRunning && !cfgState.loading && allLatest && hasBosUri;
  const wgetTip = jobRunning
    ? '同步中…'
    : cfgState.loading
      ? '检测中…'
      : !hasBosUri
        ? '未配置 JLAB_MANAGER_CONFIGURE_BOS_URI'
        : allLatest
          ? '复制 wget 下载 configure.tar 的命令'
          : '需要同步最新';
  if (wgetBtn) {
    wgetBtn.disabled = !canWget;
    wgetBtn.title = wgetTip;
  }
  if (wgetWrap) {
    wgetWrap.classList.toggle('is-disabled', !canWget);
    wgetWrap.title = wgetTip;
  }

  if (!items.length) {
    matrix.replaceChildren(element('div', 'cfg-empty', '接入机器后显示 configure 同步矩阵'));
  } else {
    const frag = document.createDocumentFragment();
    for (const item of items) {
      const mid = item.machine_id;
      const jobSource = job?.source?.machine_id === mid ? job.source : null;
      const jobTarget = job?.targets?.[mid] || null;
      const syncState = jobSource?.state === 'uploading'
        ? 'uploading'
        : (jobTarget?.state && jobTarget.state !== 'success' ? jobTarget.state : '');
      const canDrag = !jobRunning && Boolean(item.reachable) && (item.dir_exists || !cfgState.summary);
      const canDropTarget = !jobRunning && Boolean(item.reachable);

      const tile = element('div', 'cfg-tile');
      tile.setAttribute('role', 'listitem');
      tile.dataset.machineId = mid;
      tile.dataset.state = item.state || 'offline';
      if (syncState) tile.dataset.sync = syncState;
      if (cfgState.stagedSourceId === mid) tile.classList.add('cfg-staged');
      if (cfgState.justInstalled.has(mid)) tile.classList.add('cfg-just-installed');
      tile.draggable = canDrag;
      tile.title = cfgTileTooltip(item, jobTarget, jobSource);

      const top = element('div', 'cfg-tile-top');
      top.append(element('span', 'cfg-dot'), element('span', 'cfg-tile-name', item.display_name));
      const sub = element('span', 'cfg-tile-sub', cfgTileSubLabel(item, syncState));
      tile.append(top, sub);

      if (canDrag) {
        tile.addEventListener('dragstart', ev => {
          cfgState.dragSourceId = mid;
          tile.classList.add('cfg-dragging');
          try {
            ev.dataTransfer.effectAllowed = 'copy';
            ev.dataTransfer.setData('text/plain', `jlx-cfg:${mid}`);
          } catch {}
        });
        tile.addEventListener('dragend', () => {
          cfgState.dragSourceId = null;
          tile.classList.remove('cfg-dragging');
          matrix.querySelectorAll('.cfg-drop-target').forEach(el => el.classList.remove('cfg-drop-target'));
          mailbox.classList.remove('drag-over');
        });
      }

      if (canDropTarget) {
        tile.addEventListener('dragover', ev => {
          if (!cfgState.dragSourceId || cfgState.dragSourceId === mid) return;
          ev.preventDefault();
          try { ev.dataTransfer.dropEffect = 'copy'; } catch {}
          tile.classList.add('cfg-drop-target');
        });
        tile.addEventListener('dragleave', () => tile.classList.remove('cfg-drop-target'));
        tile.addEventListener('drop', ev => {
          ev.preventDefault();
          tile.classList.remove('cfg-drop-target');
          const srcId = cfgState.dragSourceId;
          cfgState.dragSourceId = null;
          if (!srcId || srcId === mid || jobRunning) return;
          void triggerConfigureSync(srcId, [mid], 'p2p', 'ask');
        });
      }

      // Click fallback (especially handy on touch devices): tap to stage into mailbox.
      tile.addEventListener('click', () => {
        if (jobRunning || !item.reachable) return;
        cfgState.stagedSourceId = cfgState.stagedSourceId === mid ? null : mid;
        renderConfigureSync();
      });

      frag.append(tile);
    }
    matrix.replaceChildren(frag);
  }

  const stagedItem = cfgState.stagedSourceId
    ? items.find(it => it.machine_id === cfgState.stagedSourceId && it.reachable)
    : null;
  if (!stagedItem) {
    cfgState.stagedSourceId = null;
    mailbox.classList.remove('has-staged');
    emptyBox.hidden = false;
    readyBox.hidden = true;
  } else {
    mailbox.classList.add('has-staged');
    emptyBox.hidden = true;
    readyBox.hidden = false;
    stagedNameEl.textContent = stagedItem.display_name;
    stagedVerEl.textContent = stagedItem.dirty
      ? '*已改'
      : (stagedItem.git_short || '未建版');
    sendAllBtn.disabled = jobRunning;
    sendAllBtn.textContent = jobRunning ? '同步中…' : '同步';
  }
  applyCfgDockHeight();
}

async function loadConfigureStatus(forceRefresh = false) {
  if (cfgState.loading) return;
  cfgState.loading = true;
  renderConfigureSync();
  try {
    const data = await api(`/api/v1/configure/status?refresh=${forceRefresh ? '1' : '0'}`);
    cfgState.summary = data;
    if (data.active_job && !cfgState.activeJob) {
      cfgState.activeJob = data.active_job;
      startConfigureJobPoll(data.active_job.job_id);
    } else if (!data.active_job && cfgState.activeJob) {
      const finished = cfgState.activeJob.phase === 'done' || cfgState.activeJob.phase === 'failed';
      if (finished && (forceRefresh || cfgAllLatest(data.machines || []))) {
        cfgState.activeJob = null;
      }
    }
  } catch (err) {
    if (forceRefresh) toast(`configure 检测失败：${err.message}`, true);
  } finally {
    cfgState.loading = false;
    renderConfigureSync();
  }
}

function stopConfigureJobPoll() {
  if (cfgState.pollTimer) {
    clearTimeout(cfgState.pollTimer);
    cfgState.pollTimer = 0;
  }
}

function startConfigureJobPoll(jobId) {
  stopConfigureJobPoll();
  const prevStates = new Map();
  if (cfgState.activeJob?.targets) {
    for (const [tid, t] of Object.entries(cfgState.activeJob.targets)) {
      prevStates.set(tid, t.state);
    }
  }

  const tick = async () => {
    try {
      const job = await api(`/api/v1/configure/jobs/${encodeURIComponent(jobId)}`);
      cfgState.activeJob = job;
      for (const [tid, t] of Object.entries(job.targets || {})) {
        if (t.state === 'success' && prevStates.get(tid) !== 'success') {
          markTileJustInstalled(tid);
        }
        prevStates.set(tid, t.state);
      }
      renderConfigureSync();
      if (job.phase === 'done' || job.phase === 'failed') {
        stopConfigureJobPoll();
        const vals = Object.values(job.targets || {});
        const okCnt = vals.filter(t => t.state === 'success').length;
        const failCnt = vals.filter(t => t.state === 'failed').length;
        const skipCnt = vals.filter(t => t.state === 'skipped').length;
        if (job.source?.state === 'failed') {
          toast(`configure 同步失败：${job.source.message || '未知错误'}`, true);
        } else if (failCnt > 0) {
          toast(`configure 同步完成：成功 ${okCnt} 台，失败 ${failCnt} 台`, true);
        } else if (okCnt > 0) {
          const skipTxt = skipCnt ? `（跳过 ${skipCnt} 台）` : '';
          toast(`configure 同步成功：${okCnt} 台已完成安装${skipTxt}`);
        } else {
          toast(`configure 同步成功（${job.source?.git_short || 'latest'}）`);
        }
        if (job.mode === 'broadcast') cfgState.stagedSourceId = null;
        await loadConfigureStatus(false);
        return;
      }
    } catch {
      stopConfigureJobPoll();
      return;
    }
    cfgState.pollTimer = setTimeout(() => { void tick(); }, 1200);
  };
  cfgState.pollTimer = setTimeout(() => { void tick(); }, 700);
}

function openConfigureConflictDialog(req, conflicts) {
  const dlg = $('#cfg-conflict-dialog');
  const list = $('#cfg-conflict-list');
  if (!dlg || !list) return;
  cfgState.pendingConflictReq = req;
  const frag = document.createDocumentFragment();
  for (const c of conflicts) {
    const row = element('div', 'cfg-conflict-item');
    row.append(
      element('strong', '', c.display_name || c.machine_id),
      element('span', 'cfg-conflict-reason', c.reason || '存在本地未提交改动'),
    );
    if (c.dirty_files?.length) {
      row.append(element('div', 'cfg-conflict-files', c.dirty_files.join(', ')));
    }
    frag.append(row);
  }
  list.replaceChildren(frag);
  const skipBtn = $('#cfg-conflict-skip');
  if (skipBtn) {
    const cleanCount = req.targetIds.length - conflicts.length;
    skipBtn.hidden = cleanCount <= 0;
  }
  dlg.showModal();
}

async function triggerConfigureSync(sourceId, targetIds, mode, conflictPolicy = 'ask') {
  if (!sourceId || (!targetIds.length && mode !== 'broadcast')) return;
  const srcName = machines.get(sourceId)?.display_name || sourceId;
  try {
    const res = await api('/api/v1/configure/sync', 'POST', {
      source_machine_id: sourceId,
      target_machine_ids: targetIds,
      mode,
      conflict_policy: conflictPolicy,
    });
    if (res.status === 'conflict') {
      openConfigureConflictDialog({ sourceId, targetIds, mode }, res.conflicts || []);
      return;
    }
    if (res.status === 'started' && res.job) {
      cfgState.activeJob = res.job;
      renderConfigureSync();
      toast(mode === 'broadcast' ? `已开始从「${srcName}」同步 configure` : `已开始将「${srcName}」的 configure 发送并安装`);
      startConfigureJobPoll(res.job_id);
    }
  } catch (err) {
    toast(`同步启动失败：${err.message}`, true);
  }
}

// ---- Resizable Configure Sync Dock ----
const CFG_DOCK_MIN_MATRIX_HEIGHT = 44;
const CFG_DOCK_MIN_DETAILS_HEIGHT = 96;
const CFG_DOCK_FALLBACK_HEIGHT = 190;

function cfgDockFixedHeight() {
  const panel = $('#cfg-sync-panel');
  if (!panel) return 84;
  const panelStyle = getComputedStyle(panel);
  const headH = panel.querySelector('.cfg-head')?.getBoundingClientRect().height || 24;
  const mailboxH = $('#cfg-mailbox')?.getBoundingClientRect().height || 38;
  const gap = parseFloat(panelStyle.rowGap) || 6;
  const pad = (parseFloat(panelStyle.paddingTop) || 0) + (parseFloat(panelStyle.paddingBottom) || 0);
  return headH + mailboxH + gap * 2 + pad;
}

function cfgDockDefaultHeight() {
  const panel = $('#cfg-sync-panel');
  const matrix = $('#cfg-matrix');
  if (!panel || !matrix) return CFG_DOCK_FALLBACK_HEIGHT;
  const matrixStyle = getComputedStyle(matrix);
  const firstTile = matrix.querySelector('.cfg-tile');
  const tileH = firstTile?.getBoundingClientRect().height || 44;
  const rowGap = parseFloat(matrixStyle.rowGap) || 5;
  const matrixPad = (parseFloat(matrixStyle.paddingTop) || 0) + (parseFloat(matrixStyle.paddingBottom) || 0);
  const matrixH = tileH * 2 + rowGap + matrixPad;
  return Math.round(cfgDockFixedHeight() + matrixH);
}

function cfgDockBounds() {
  const board = $('#host-board');
  const boardH = board?.getBoundingClientRect().height || 0;
  const min = Math.round(cfgDockFixedHeight() + CFG_DOCK_MIN_MATRIX_HEIGHT);
  const max = boardH > 0
    ? Math.max(min, Math.round(boardH - CFG_DOCK_MIN_DETAILS_HEIGHT))
    : 620;
  return { min, max };
}

function clampCfgDockHeight(height) {
  const { min, max } = cfgDockBounds();
  const value = Number.isFinite(height) ? height : cfgDockDefaultHeight();
  return Math.max(min, Math.min(max, Math.round(value)));
}

function applyCfgDockHeight() {
  const panel = $('#cfg-sync-panel');
  const board = $('#host-board');
  const handle = $('#resize-cfg-dock');
  if (!panel || !board || board.hidden || handle?.classList.contains('cfg-dock-dragging')) return;
  const pref = Number(readUiPrefs().cfgDockHeight);
  const height = Number.isFinite(pref) && pref > 0 ? pref : cfgDockDefaultHeight();
  panel.style.setProperty('--cfg-dock-height', `${clampCfgDockHeight(height)}px`);
}

function setupConfigureDockResizer() {
  const handle = $('#resize-cfg-dock');
  const panel = $('#cfg-sync-panel');
  if (!handle || !panel) return;
  let raf = 0;
  let pending = null;

  handle.addEventListener('dblclick', () => {
    writeUiPrefs({ cfgDockHeight: null });
    applyCfgDockHeight();
  });

  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    const shell = $('#shell');
    const startHeight = panel.getBoundingClientRect().height;
    const startY = event.clientY;
    const ac = new AbortController();
    const opts = { signal: ac.signal };
    pending = null;
    handle.classList.add('cfg-dock-dragging');
    shell.classList.add('cfg-dock-resizing');
    handle.setPointerCapture(event.pointerId);

    handle.addEventListener('pointermove', e => {
      if (e.pointerId !== event.pointerId) return;
      pending = clampCfgDockHeight(startHeight + (startY - e.clientY));
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (pending !== null) panel.style.setProperty('--cfg-dock-height', `${pending}px`);
        });
      }
    }, opts);

    const end = e => {
      if (e.pointerId !== event.pointerId) return;
      ac.abort();
      cancelAnimationFrame(raf);
      raf = 0;
      handle.classList.remove('cfg-dock-dragging');
      shell.classList.remove('cfg-dock-resizing');
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      if (pending !== null) {
        panel.style.setProperty('--cfg-dock-height', `${pending}px`);
        writeUiPrefs({ cfgDockHeight: pending });
        pending = null;
      }
    };
    handle.addEventListener('pointerup', end, opts);
    handle.addEventListener('pointercancel', end, opts);
    handle.addEventListener('lostpointercapture', end, opts);
  });

  handle.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const step = event.shiftKey ? 48 : 16;
    const current = panel.getBoundingClientRect().height;
    const next = clampCfgDockHeight(current + (event.key === 'ArrowUp' ? step : -step));
    panel.style.setProperty('--cfg-dock-height', `${next}px`);
    writeUiPrefs({ cfgDockHeight: next });
  });
}

function setupConfigureSyncPanel() {
  const mailbox = $('#cfg-mailbox');
  const dropLatestBtn = $('#cfg-drop-latest');
  const wgetBtn = $('#cfg-wget');
  const refreshBtn = $('#cfg-refresh');
  const clearStageBtn = $('#cfg-clear-stage');
  const sendAllBtn = $('#cfg-send-all');
  const conflictDlg = $('#cfg-conflict-dialog');
  if (!mailbox) return;

  mailbox.addEventListener('dragover', ev => {
    if (!cfgState.dragSourceId) return;
    ev.preventDefault();
    try { ev.dataTransfer.dropEffect = 'copy'; } catch {}
    mailbox.classList.add('drag-over');
  });
  mailbox.addEventListener('dragleave', ev => {
    if (!mailbox.contains(ev.relatedTarget)) mailbox.classList.remove('drag-over');
  });
  mailbox.addEventListener('drop', ev => {
    ev.preventDefault();
    mailbox.classList.remove('drag-over');
    const srcId = cfgState.dragSourceId;
    cfgState.dragSourceId = null;
    if (!srcId) return;
    cfgState.stagedSourceId = srcId;
    renderConfigureSync();
    const name = machines.get(srcId)?.display_name || srcId;
    toast(`已投递「${name}」到信箱，点击「同步」开始同步`);
  });

  dropLatestBtn?.addEventListener('click', () => {
    const items = cfgItemsList();
    const recId = cfgState.summary?.recommended_source_id || items.find(it => it.reachable && it.dir_exists)?.machine_id;
    if (!recId) {
      toast('暂无可投递的在线机器', true);
      return;
    }
    cfgState.stagedSourceId = recId;
    renderConfigureSync();
    const name = machines.get(recId)?.display_name || recId;
    toast(`已一键投递最新「${name}」到信箱，点击「同步」开始同步`);
  });

  wgetBtn?.addEventListener('click', () => {
    if (wgetBtn.disabled) return;
    void copyText(cfgWgetCommand(), ' wget 命令');
  });

  refreshBtn?.addEventListener('click', () => { void loadConfigureStatus(true); });
  clearStageBtn?.addEventListener('click', () => {
    cfgState.stagedSourceId = null;
    renderConfigureSync();
  });
  sendAllBtn?.addEventListener('click', () => {
    const srcId = cfgState.stagedSourceId;
    if (!srcId) return;
    const targets = cfgItemsList()
      .filter(it => it.machine_id !== srcId && it.reachable)
      .map(it => it.machine_id);
    void triggerConfigureSync(srcId, targets, 'broadcast', 'ask');
  });

  if (conflictDlg) {
    conflictDlg.querySelectorAll('[data-close]').forEach(btn => {
      btn.onclick = () => {
        cfgState.pendingConflictReq = null;
        conflictDlg.close();
      };
    });
    $('#cfg-conflict-skip').onclick = () => {
      const req = cfgState.pendingConflictReq;
      cfgState.pendingConflictReq = null;
      conflictDlg.close();
      if (req) void triggerConfigureSync(req.sourceId, req.targetIds, req.mode, 'skip');
    };
    $('#cfg-conflict-backup').onclick = () => {
      const req = cfgState.pendingConflictReq;
      cfgState.pendingConflictReq = null;
      conflictDlg.close();
      if (req) void triggerConfigureSync(req.sourceId, req.targetIds, req.mode, 'backup_overwrite');
    };
  }
}
setupConfigureSyncPanel();
setupConfigureDockResizer();

// ---- Bootstrap ----
async function bootstrap() {
  const request = ++bootstrapGeneration;
  applyUiPrefs();
  try {
    let prefetched = null;
    if (window.__JLX_BOOT__) {
      const p = window.__JLX_BOOT__;
      window.__JLX_BOOT__ = null;
      prefetched = await p;
    }
    const result = prefetched || await api('/api/v1/bootstrap');
    if (!applyBootstrap(result, request)) throw new Error('无法读取工作台配置');

    let tab = null;
    try { tab = JSON.parse(sessionStorage.getItem(TAB_STORAGE_KEY)); } catch {}
    let localLast = null;
    if (!tab) {
      try { localLast = JSON.parse(localStorage.getItem(LAST_WORKSPACE_KEY)); } catch {}
    }
    const savedTab = tab || localLast;

    if (savedTab?.directories && typeof savedTab.directories === 'object') {
      for (const [id, p] of Object.entries(savedTab.directories)) {
        if (validPath(p)) directories.set(id, { path: p });
      }
    }

    const prefM = savedTab?.machineId && machines.has(savedTab.machineId)
      ? savedTab.machineId
      : machines.has(result.preferences?.machine_id)
        ? result.preferences.machine_id
        : machines.keys().next().value || null;
    const prefL = savedTab?.labId && findLab(savedTab.labId)
      ? savedTab.labId
      : result.preferences?.lab_id;

    const srvScrollback = Number(result.preferences?.term_scrollback);
    if (Number.isFinite(srvScrollback) && srvScrollback >= 500 && srvScrollback <= 50000) {
      const localSb = Number(readUiPrefs().termSettings?.scrollback);
      if (Number.isFinite(localSb) && localSb >= 500 && localSb <= 50000 && localSb !== srvScrollback) {
        if (srvScrollback === 5000) {
          preferenceWrite = preferenceWrite
            .then(() => api('/api/v1/preferences', 'PUT', { term_scrollback: Math.round(localSb) }))
            .catch(() => {});
        } else {
          const isMobile = matchMedia('(max-width: 640px)').matches;
          const synced = normalizeTermSettings({ ...getTermSettings(), scrollback: Math.round(srvScrollback) }, isMobile);
          writeUiPrefs({ termSettings: synced });
          syncSettingsDialogUi(synced);
        }
      } else if (!Number.isFinite(localSb) && srvScrollback !== 5000) {
        const isMobile = matchMedia('(max-width: 640px)').matches;
        const synced = normalizeTermSettings({ ...getTermSettings(), scrollback: Math.round(srvScrollback) }, isMobile);
        writeUiPrefs({ termSettings: synced });
        syncSettingsDialogUi(synced);
      }
    }

    $('#boot').hidden = true;
    $('#shell').hidden = false;
    if (savedTab?.inspectorOpen) {
      $('#inspector').hidden = false;
    }
    ensureDock();
    const serverWs = result.workspace;
    const localDesk = readLocalDesktops();
    if (Array.isArray(serverWs?.desktops) && serverWs.desktops.length > 0) {
      desktops = serverWs.desktops.map(sanitizeDesktopItem).filter(Boolean);
      activeDesktopId = serverWs.active_desktop_id || desktops[0]?.id || '';
    } else if (localDesk?.desktops?.length) {
      desktops = localDesk.desktops;
      activeDesktopId = localDesk.activeDesktopId || desktops[0]?.id || '';
    }
    if (savedTab?.activeDesktopId && desktops.some(d => d.id === savedTab.activeDesktopId)) {
      activeDesktopId = savedTab.activeDesktopId;
    }

    if (tab?.dock) {
      if (tab.activePresetId && presets.has(tab.activePresetId)) activePresetId = tab.activePresetId;
      dock.restoreState(tab.dock, resolveDocKey);
      syncCurrentDesktopFromDock();
    } else if (desktops.length > 0) {
      const cur = currentDesktop();
      dock.applyPreset(cur, resolveLiveWindow, { animate: false });
      for (const d of desktops) {
        for (const t of presetTabsOf(d)) {
          if (t.kind === 'terminal') jlxOpenedTerminals.add(`${t.lab_id}:${t.target}`);
        }
      }
      lastSyncedWsJson = JSON.stringify(buildServerWorkspacePayload());
    } else if (serverWs && Array.isArray(serverWs.windows)) {
      if (serverWs.active_preset_id && presets.has(serverWs.active_preset_id)) {
        activePresetId = serverWs.active_preset_id;
      }
      if (serverWs.windows.length > 0 || (serverWs.layout && serverWs.layout !== 'single')) {
        dock.applyPreset(serverWs, resolveLiveWindow, { animate: false });
        for (const w of serverWs.windows) {
          for (const t of (Array.isArray(w.tabs) && w.tabs.length ? w.tabs : [w])) {
            if (t.kind === 'terminal') jlxOpenedTerminals.add(`${t.lab_id}:${t.target}`);
          }
        }
      }
      syncCurrentDesktopFromDock();
      lastSyncedWsJson = JSON.stringify(buildServerWorkspacePayload());
    } else if (localLast?.dock) {
      if (localLast.activePresetId && presets.has(localLast.activePresetId)) activePresetId = localLast.activePresetId;
      dock.restoreState(localLast.dock, resolveDocKey);
      syncCurrentDesktopFromDock();
    } else {
      currentDesktop();
      persistLocalDesktops();
    }

    for (const { l } of allLabs()) {
      dock?.setLabOffline(l.id, isLabOfflineState(l));
    }

    setContextLab(prefM, prefL, false);
    if (savedTab?.inspectorOpen) {
      setInspector(savedTab.board === 'host' ? 'host' : 'files', true);
    }
    booting = false;
    renderPresets();
    updateWorkspaceChrome();
    dock?._layoutGeometry();
    dock?.syncAllTerminalSizes?.();
    refreshAllSessions();
    setTimeout(() => { void loadConfigureStatus(false); }, 350);
  } catch (error) {
    booting = false;
    $('#shell').hidden = true;
    $('#boot').hidden = false;
    $('#boot-message').textContent = `工作台加载失败：${error.message}`;
    $('#boot-retry').hidden = false;
  }
}

$('#boot-retry').onclick = () => location.reload();
bootstrap();

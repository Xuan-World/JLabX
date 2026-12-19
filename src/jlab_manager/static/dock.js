export const SNAP_LAYOUTS = [
  { id: 'single', count: 1, label: '单窗口' },
  { id: 'cols-2', count: 2, label: '左右双窗' },
  { id: 'rows-2', count: 2, label: '上下双窗' },
  { id: 'left-1-right-2', count: 3, label: '左 1 · 右上下 2' },
  { id: 'left-2-right-1', count: 3, label: '左上下 2 · 右 1' },
  { id: 'cols-3', count: 3, label: '左中右三窗' },
  { id: 'quad', count: 4, label: '四宫格' },
  { id: 'left-1-right-3', count: 4, label: '左 1 · 右上中下 3' },
  { id: 'top-1-bottom-3', count: 4, label: '上 1 · 下左中右 3' },
  { id: 'grid-6', count: 6, label: '六宫格' },
];

const LAYOUT_ALIASES = new Map([
  ['columns', 'cols-2'],
  ['rows', 'rows-2'],
]);

const LAYOUT_MAP = new Map(SNAP_LAYOUTS.map(l => [l.id, l]));

export function normalizeLayoutId(id) {
  const mapped = LAYOUT_ALIASES.get(id) || id;
  return LAYOUT_MAP.has(mapped) ? mapped : 'single';
}

function autoLayoutForCount(n, currentLayout) {
  const cur = LAYOUT_MAP.get(currentLayout);
  if (cur && cur.count === n) return currentLayout;
  if (n <= 1) return 'single';
  if (n === 2) return 'cols-2';
  if (n === 3) return currentLayout === 'cols-3' || currentLayout === 'left-2-right-1' ? currentLayout : 'left-1-right-2';
  if (n === 4) return currentLayout === 'left-1-right-3' || currentLayout === 'top-1-bottom-3' ? currentLayout : 'quad';
  return 'grid-6';
}

function inferCompactLayout(prevLayout, keptSlots) {
  const n = keptSlots.length;
  if (n <= 1) return { layout: 'single', slots: keptSlots.map(x => x.slot) };
  if (n === 2) {
    const idxs = keptSlots.map(x => x.origIndex);
    if (
      (prevLayout === 'left-1-right-2' && idxs[0] === 1 && idxs[1] === 2)
      || (prevLayout === 'left-2-right-1' && idxs[0] === 0 && idxs[1] === 1)
      || prevLayout === 'rows-2'
    ) {
      return { layout: 'rows-2', slots: keptSlots.map(x => x.slot) };
    }
    return { layout: 'cols-2', slots: keptSlots.map(x => x.slot) };
  }
  if (n === 3 && prevLayout === 'quad') {
    const byOrig = new Map(keptSlots.map(x => [x.origIndex, x.slot]));
    // quad slot map: 0=TL, 1=TR, 2=BL, 3=BR
    if (!byOrig.has(0)) {
      return { layout: 'left-1-right-2', slots: [byOrig.get(2), byOrig.get(1), byOrig.get(3)] };
    }
    if (!byOrig.has(2)) {
      return { layout: 'left-1-right-2', slots: [byOrig.get(0), byOrig.get(1), byOrig.get(3)] };
    }
    if (!byOrig.has(1)) {
      return { layout: 'left-2-right-1', slots: [byOrig.get(0), byOrig.get(2), byOrig.get(3)] };
    }
    if (!byOrig.has(3)) {
      return { layout: 'left-2-right-1', slots: [byOrig.get(0), byOrig.get(2), byOrig.get(1)] };
    }
  }
  return { layout: autoLayoutForCount(n, prevLayout), slots: keptSlots.map(x => x.slot) };
}

function resolveSplitInsertion(prevLayout, occupied, anchorIdx, zone, newSlot) {
  const n = occupied.length;
  if (n === 0) {
    return { slots: [newSlot], layout: 'single', activePane: 0 };
  }
  if (n === 1) {
    const insertAt = (zone === 'left' || zone === 'top') ? 0 : 1;
    const slots = [...occupied];
    slots.splice(insertAt, 0, newSlot);
    const layout = (zone === 'top' || zone === 'bottom') ? 'rows-2' : 'cols-2';
    return { slots, layout, activePane: insertAt };
  }
  if (n === 2) {
    const [a, b] = occupied;
    if (prevLayout === 'rows-2') {
      if (zone === 'right') {
        return { slots: [a, b, newSlot], layout: 'left-2-right-1', activePane: 2 };
      }
      if (zone === 'left') {
        return { slots: [newSlot, a, b], layout: 'left-1-right-2', activePane: 0 };
      }
    } else {
      if (zone === 'top' || zone === 'bottom') {
        if (anchorIdx === 0) {
          const insertAt = zone === 'top' ? 0 : 1;
          const slots = [a, b];
          slots.splice(insertAt, 0, newSlot);
          return { slots, layout: 'left-2-right-1', activePane: insertAt };
        }
        const insertAt = zone === 'top' ? 1 : 2;
        const slots = [a, b];
        slots.splice(insertAt, 0, newSlot);
        return { slots, layout: 'left-1-right-2', activePane: insertAt };
      }
      const insertAt = zone === 'left' ? anchorIdx : anchorIdx + 1;
      const slots = [a, b];
      slots.splice(insertAt, 0, newSlot);
      return { slots, layout: 'cols-3', activePane: insertAt };
    }
  }
  if (n === 3) {
    const [a, b, c] = occupied;
    if (prevLayout === 'left-2-right-1' && anchorIdx === 2 && (zone === 'top' || zone === 'bottom')) {
      if (zone === 'bottom') {
        return { slots: [a, c, b, newSlot], layout: 'quad', activePane: 3 };
      }
      return { slots: [a, newSlot, b, c], layout: 'quad', activePane: 1 };
    }
    if (prevLayout === 'left-1-right-2') {
      if (anchorIdx === 0 && (zone === 'top' || zone === 'bottom')) {
        if (zone === 'bottom') {
          return { slots: [a, b, newSlot, c], layout: 'quad', activePane: 2 };
        }
        return { slots: [newSlot, b, a, c], layout: 'quad', activePane: 0 };
      }
      if ((anchorIdx === 1 || anchorIdx === 2) && (zone === 'top' || zone === 'bottom')) {
        const insertAt = zone === 'top' ? anchorIdx : anchorIdx + 1;
        const slots = [a, b, c];
        slots.splice(insertAt, 0, newSlot);
        return { slots, layout: 'left-1-right-3', activePane: insertAt };
      }
    }
  }
  const insertAt = (zone === 'left' || zone === 'top') ? anchorIdx : anchorIdx + 1;
  const slots = [...occupied];
  slots.splice(insertAt, 0, newSlot);
  return { slots, layout: autoLayoutForCount(slots.length, prevLayout), activePane: insertAt };
}

const DEFAULT_SPLITS = {
  x: 50,
  y: 50,
  x1: 33.3,
  x2: 66.7,
  y1: 33.3,
  y2: 66.7,
};

const MIN_RATIO = 16;
const MAX_RATIO = 84;
const MIN_GAP_3 = 14;
const FLIP_MS = 260;
const FLIP_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const REDUCED_MOTION = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const ICONS = {
  grip: '<svg viewBox="0 0 12 16" fill="currentColor"><circle cx="3.8" cy="4" r="1.15"/><circle cx="8.2" cy="4" r="1.15"/><circle cx="3.8" cy="8" r="1.15"/><circle cx="8.2" cy="8" r="1.15"/><circle cx="3.8" cy="12" r="1.15"/><circle cx="8.2" cy="12" r="1.15"/></svg>',
  workspace: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M2 6h12M6 6v7.5"/></svg>',
  terminal: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5l3 3-3 3M8.5 11h4"/></svg>',
  notebook: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2" width="10" height="12" rx="1.5"/><path d="M5.5 5.5h5M5.5 8.5h3.5M5.5 11h2"/></svg>',
  file: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9 2.5V6h3"/></svg>',
  pin: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.7 2.8l3.5 3.5-1.4 1.4-.9-.3-2.5 2.5.4 2.1-1 1-2.5-2.5L2.5 13.3l2.8-2.8-2.5-2.5 1-1 2.1.4 2.5-2.5-.3-.9 1.6-1.2z"/></svg>',
  zoomIn: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9"/></svg>',
  zoomOut: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 6.5h4v-4M9.5 6.5L13.5 2.5M6.5 9.5h-4v4M6.5 9.5L2.5 13.5"/></svg>',
  external: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M12.5 9v3.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1H7"/></svg>',
  close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.8v2.7h-2.7"/></svg>',
  plus: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  splitRight: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M8 2.5v11"/></svg>',
  chevronDown: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.25 6.25L8 10l3.75-3.75"/></svg>',
  chevronRight: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6.25 4.25L10 8l-3.75 3.75"/></svg>',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconSpan(name, cls = 'jld-ico') {
  const span = el('span', cls);
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = ICONS[name] || ICONS.terminal;
  return span;
}

function emptySlot() {
  return { tabs: [], activeKey: null, pinned: false };
}

function cloneSlot(s) {
  const tabs = Array.isArray(s?.tabs) ? [...s.tabs] : [];
  const activeKey = tabs.includes(s?.activeKey) ? s.activeKey : (tabs[0] || null);
  return { tabs, activeKey, pinned: Boolean(s?.pinned && tabs.length) };
}

// Focus tracking inside iframes
const frameFocus = new WeakMap();
let focusTimer;
let lastFocusedFrame = null;
function syncFrameFocus() {
  clearTimeout(focusTimer);
  const frame = document.activeElement;
  const activate = frameFocus.get(frame);
  if (activate && !document.hidden && document.hasFocus()) {
    if (lastFocusedFrame !== frame) activate();
    lastFocusedFrame = frame;
    focusTimer = setTimeout(syncFrameFocus, 120);
  } else {
    lastFocusedFrame = null;
  }
}
function queueFocusCheck() {
  lastFocusedFrame = null;
  clearTimeout(focusTimer);
  focusTimer = setTimeout(syncFrameFocus, 0);
}
window.addEventListener('blur', queueFocusCheck);
window.addEventListener('focus', queueFocusCheck);
document.addEventListener('visibilitychange', queueFocusCheck);

/**
 * Compute pixel rectangles for windows and draggable splitters for all Snap Layouts.
 */
function computeSnapGeometry(layout, splits, totalW, totalH, pad, gap) {
  const x0 = pad;
  const y0 = pad;
  const W = Math.max(40, totalW - pad * 2);
  const H = Math.max(40, totalH - pad * 2);

  const twoSplit = (total, ratio) => {
    const usable = Math.max(20, total - gap);
    const first = Math.round(usable * (ratio / 100));
    const second = usable - first;
    return [first, second];
  };

  const threeSplit = (total, r1, r2) => {
    const usable = Math.max(30, total - gap * 2);
    const a = Math.round(usable * (r1 / 100));
    const ab = Math.round(usable * (r2 / 100));
    const b = Math.max(10, ab - a);
    const c = Math.max(10, usable - a - b);
    return [a, b, c];
  };

  const rects = [];
  const handles = [];

  if (layout === 'single') {
    rects.push({ x: x0, y: y0, w: W, h: H });
  } else if (layout === 'cols-2') {
    const [w1, w2] = twoSplit(W, splits.x);
    rects.push(
      { x: x0, y: y0, w: w1, h: H },
      { x: x0 + w1 + gap, y: y0, w: w2, h: H },
    );
    handles.push({ key: 'x', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap });
  } else if (layout === 'rows-2') {
    const [h1, h2] = twoSplit(H, splits.y);
    rects.push(
      { x: x0, y: y0, w: W, h: h1 },
      { x: x0, y: y0 + h1 + gap, w: W, h: h2 },
    );
    handles.push({ key: 'y', axis: 'y', x: x0, y: y0 + h1, w: W, h: gap, span: H - gap });
  } else if (layout === 'left-1-right-2') {
    const [w1, w2] = twoSplit(W, splits.x);
    const [h1, h2] = twoSplit(H, splits.y);
    const rx = x0 + w1 + gap;
    rects.push(
      { x: x0, y: y0, w: w1, h: H },
      { x: rx, y: y0, w: w2, h: h1 },
      { x: rx, y: y0 + h1 + gap, w: w2, h: h2 },
    );
    handles.push(
      { key: 'x', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap },
      { key: 'y', axis: 'y', x: rx, y: y0 + h1, w: w2, h: gap, span: H - gap },
    );
  } else if (layout === 'left-2-right-1') {
    const [w1, w2] = twoSplit(W, splits.x);
    const [h1, h2] = twoSplit(H, splits.y);
    rects.push(
      { x: x0, y: y0, w: w1, h: h1 },
      { x: x0, y: y0 + h1 + gap, w: w1, h: h2 },
      { x: x0 + w1 + gap, y: y0, w: w2, h: H },
    );
    handles.push(
      { key: 'x', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap },
      { key: 'y', axis: 'y', x: x0, y: y0 + h1, w: w1, h: gap, span: H - gap },
    );
  } else if (layout === 'cols-3') {
    const [w1, w2, w3] = threeSplit(W, splits.x1, splits.x2);
    const c2 = x0 + w1 + gap;
    const c3 = c2 + w2 + gap;
    rects.push(
      { x: x0, y: y0, w: w1, h: H },
      { x: c2, y: y0, w: w2, h: H },
      { x: c3, y: y0, w: w3, h: H },
    );
    handles.push(
      { key: 'x1', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap * 2 },
      { key: 'x2', axis: 'x', x: c2 + w2, y: y0, w: gap, h: H, span: W - gap * 2 },
    );
  } else if (layout === 'quad') {
    const [w1, w2] = twoSplit(W, splits.x);
    const [h1, h2] = twoSplit(H, splits.y);
    const rx = x0 + w1 + gap;
    const by = y0 + h1 + gap;
    rects.push(
      { x: x0, y: y0, w: w1, h: h1 },
      { x: rx, y: y0, w: w2, h: h1 },
      { x: x0, y: by, w: w1, h: h2 },
      { x: rx, y: by, w: w2, h: h2 },
    );
    handles.push(
      { key: 'x', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap },
      { key: 'y', axis: 'y', x: x0, y: y0 + h1, w: W, h: gap, span: H - gap },
    );
  } else if (layout === 'left-1-right-3') {
    const [w1, w2] = twoSplit(W, splits.x);
    const [h1, h2, h3] = threeSplit(H, splits.y1, splits.y2);
    const rx = x0 + w1 + gap;
    const r2y = y0 + h1 + gap;
    const r3y = r2y + h2 + gap;
    rects.push(
      { x: x0, y: y0, w: w1, h: H },
      { x: rx, y: y0, w: w2, h: h1 },
      { x: rx, y: r2y, w: w2, h: h2 },
      { x: rx, y: r3y, w: w2, h: h3 },
    );
    handles.push(
      { key: 'x', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap },
      { key: 'y1', axis: 'y', x: rx, y: y0 + h1, w: w2, h: gap, span: H - gap * 2 },
      { key: 'y2', axis: 'y', x: rx, y: r2y + h2, w: w2, h: gap, span: H - gap * 2 },
    );
  } else if (layout === 'top-1-bottom-3') {
    const [h1, h2] = twoSplit(H, splits.y);
    const [w1, w2, w3] = threeSplit(W, splits.x1, splits.x2);
    const by = y0 + h1 + gap;
    const c2 = x0 + w1 + gap;
    const c3 = c2 + w2 + gap;
    rects.push(
      { x: x0, y: y0, w: W, h: h1 },
      { x: x0, y: by, w: w1, h: h2 },
      { x: c2, y: by, w: w2, h: h2 },
      { x: c3, y: by, w: w3, h: h2 },
    );
    handles.push(
      { key: 'y', axis: 'y', x: x0, y: y0 + h1, w: W, h: gap, span: H - gap },
      { key: 'x1', axis: 'x', x: x0 + w1, y: by, w: gap, h: h2, span: W - gap * 2 },
      { key: 'x2', axis: 'x', x: c2 + w2, y: by, w: gap, h: h2, span: W - gap * 2 },
    );
  } else {
    // grid-6 (2 rows x 3 cols)
    const [w1, w2, w3] = threeSplit(W, splits.x1, splits.x2);
    const [h1, h2] = twoSplit(H, splits.y);
    const c2 = x0 + w1 + gap;
    const c3 = c2 + w2 + gap;
    const by = y0 + h1 + gap;
    rects.push(
      { x: x0, y: y0, w: w1, h: h1 },
      { x: c2, y: y0, w: w2, h: h1 },
      { x: c3, y: y0, w: w3, h: h1 },
      { x: x0, y: by, w: w1, h: h2 },
      { x: c2, y: by, w: w2, h: h2 },
      { x: c3, y: by, w: w3, h: h2 },
    );
    handles.push(
      { key: 'x1', axis: 'x', x: x0 + w1, y: y0, w: gap, h: H, span: W - gap * 2 },
      { key: 'x2', axis: 'x', x: c2 + w2, y: y0, w: gap, h: H, span: W - gap * 2 },
      { key: 'y', axis: 'y', x: x0, y: y0 + h1, w: W, h: gap, span: H - gap },
    );
  }

  return { rects, handles };
}

/**
 * Edge-Browser Tabbed + macOS/Win11 Snap-Tiling Rounded Window Engine.
 * - Each rounded window card behaves like an Edge/Chrome browser window with its own horizontal tab bar!
 * - Multiple terminals/files can stack as tabs inside any window (only the active tab renders; others switch in 0ms without reloading).
 * - Each tab has a `×` close button that ONLY closes the UI tab/window (remote terminal keeps running; trash icon in sidebar kills it).
 * - Drag any tab from one browser window to another browser window's tab bar to move/stack it across windows, reorder tabs, or tear off to a split edge!
 * - Drag the window grip (`⋮⋮`) to swap entire browser windows.
 */
export class Dock {
  constructor(container, callbacks = {}) {
    if (typeof callbacks === 'function') callbacks = { onFocus: callbacks };
    this.callbacks = callbacks;
    this.layout = 'single';
    this.activePane = 0;
    this.zoomedPane = null;
    this._forceEmptySlot = false;
    this._splits = { ...DEFAULT_SPLITS };
    this._slots = Array.from({ length: 6 }, emptySlot);
    this._docs = new Map(); // key -> { key, labId, machineId, machineName, labName, kind, target, title, href, layer, frame }
    this._offlineLabs = new Set();
    this._gesture = null;
    this._raf = 0;
    this._splitAnim = 0;
    this._flipState = null;
    this._inFlipMutate = false;
    this._disposed = false;

    this._root = el('div', 'jld-dock');
    this._root.setAttribute('role', 'group');
    this._root.setAttribute('aria-label', '终端与文档窗口工作区');

    this._welcomeStage = el('div', 'jld-welcome-stage');
    this._root.append(this._welcomeStage);

    this._panes = Array.from({ length: 6 }, (_, i) => this._makeWindowCard(i));
    this._dividerPool = new Map();

    this._dropIndicator = el('div', 'jld-drop-indicator');
    this._dropBadge = el('span', 'jld-drop-badge');
    this._dropIndicator.append(this._dropBadge);
    this._dropIndicator.hidden = true;

    this._tabInsertMarker = el('div', 'jld-tab-insert-slot');
    this._tabInsertBadge = el('span', 'jld-tab-insert-badge');
    this._tabInsertMarker.append(this._tabInsertBadge);
    this._tabInsertMarker.hidden = true;
    this._slidingTabNodes = [];

    this._contextMenu = el('div', 'jld-ctx-menu');
    this._contextMenu.setAttribute('role', 'menu');
    this._contextMenu.hidden = true;

    this._subContextMenu = el('div', 'jld-ctx-menu jld-ctx-submenu');
    this._subContextMenu.setAttribute('role', 'menu');
    this._subContextMenu.hidden = true;
    this._subTriggerBtn = null;

    this._waterfallSpacer = el('div', 'jld-waterfall-spacer');
    this._waterfallSpacer.setAttribute('aria-hidden', 'true');
    this._waterfallSpacer.hidden = true;

    this._root.append(this._waterfallSpacer, this._dropIndicator, this._tabInsertMarker, this._contextMenu, this._subContextMenu);

    this._resizeObserver = new ResizeObserver(() => {
      if (!this._disposed) this._layoutGeometry();
    });
    this._resizeObserver.observe(this._root);

    this._onDocPointerDown = e => {
      if (!this._contextMenu.hidden && !this._contextMenu.contains(e.target) && !this._subContextMenu.contains(e.target)) {
        this._hideContextMenu();
      }
    };
    this._onDocKeyDown = e => {
      if (e.key === 'Escape') {
        if (!this._contextMenu.hidden) this._hideContextMenu();
        else if (this._gesture) this._endGesture();
      }
    };
    this._onWindowBlur = () => this._hideContextMenu();
    this._onGlobalMenu = e => {
      if (e.detail?.source !== 'dock') this._hideContextMenu();
    };
    document.addEventListener('pointerdown', this._onDocPointerDown);
    document.addEventListener('keydown', this._onDocKeyDown);
    window.addEventListener('blur', this._onWindowBlur);
    window.addEventListener('jlx:contextmenu', this._onGlobalMenu);

    container.append(this._root);
    this._render();
  }

  get _count() { return LAYOUT_MAP.get(this.layout)?.count || 1; }
  get activeKey() { return this._slots[this.activePane]?.activeKey || null; }
  get activeDoc() { return this._docs.get(this.activeKey) || null; }

  _isMobileView(W = this._root.clientWidth) {
    return Boolean(window.matchMedia?.('(max-width: 680px)').matches) || (W > 0 && W <= 640);
  }

  _scrollSlotIntoView(slotIndex) {
    if (!this._root.hasAttribute('data-mobile-waterfall')) return;
    const card = this._panes[slotIndex]?.node;
    if (!card || card.hidden) return;
    requestAnimationFrame(() => {
      if (!this._root.hasAttribute('data-mobile-waterfall') || card.hidden) return;
      const top = parseFloat(card.style.top) || 0;
      const h = parseFloat(card.style.height) || card.offsetHeight;
      const cur = this._root.scrollTop;
      const viewH = this._root.clientHeight;
      if (top < cur + 4 || top + Math.min(h, viewH * 0.65) > cur + viewH - 4) {
        this._root.scrollTo({ top: Math.max(0, top - 6), behavior: REDUCED_MOTION() ? 'auto' : 'smooth' });
      }
    });
  }

  get openWindowCount() {
    let n = 0;
    for (let i = 0; i < this._count; i++) if (this._slots[i].tabs.length > 0) n++;
    return n;
  }

  get openTabCount() {
    let n = 0;
    for (let i = 0; i < this._count; i++) n += this._slots[i].tabs.length;
    return n;
  }

  get pinnedCount() {
    let n = 0;
    for (let i = 0; i < this._count; i++) if (this._slots[i].pinned && this._slots[i].tabs.length > 0) n++;
    return n;
  }

  findDocLocation(key) {
    for (let i = 0; i < 6; i++) {
      const idx = this._slots[i].tabs.indexOf(key);
      if (idx >= 0) return { slot: i, tabIndex: idx };
    }
    return null;
  }

  getOpenKeys() {
    const keys = [];
    for (let i = 0; i < this._count; i++) keys.push(...this._slots[i].tabs);
    return keys;
  }

  isDocOpen(key) {
    const loc = this.findDocLocation(key);
    return Boolean(loc && loc.slot < this._count);
  }

  isDocVisible(key) {
    for (let i = 0; i < this._count; i++) {
      if (this.zoomedPane !== null && i !== this.zoomedPane) continue;
      if (this._slots[i].activeKey === key) return true;
    }
    return false;
  }

  openDocsCountForLab(labId) {
    let n = 0;
    for (const k of this.getOpenKeys()) {
      if (this._docs.get(k)?.labId === labId) n++;
    }
    return n;
  }

  openDocsCountForMachine(machineId) {
    let n = 0;
    for (const k of this.getOpenKeys()) {
      if (this._docs.get(k)?.machineId === machineId) n++;
    }
    return n;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._finishFlip({ skipSync: true });
    this._endGesture();
    this._resizeObserver.disconnect();
    cancelAnimationFrame(this._raf);
    cancelAnimationFrame(this._splitAnim);
    document.removeEventListener('pointerdown', this._onDocPointerDown);
    document.removeEventListener('keydown', this._onDocKeyDown);
    window.removeEventListener('blur', this._onWindowBlur);
    window.removeEventListener('jlx:contextmenu', this._onGlobalMenu);
    for (const doc of this._docs.values()) {
      if (doc.frame) frameFocus.delete(doc.frame);
      doc.widget?.dispose?.();
      doc.layer.remove();
    }
    this._docs.clear();
    this._root.remove();
  }

  // ---- Snapshot / Restore / Preset Export ----

  snapshot() {
    return {
      version: 4,
      layout: this.layout,
      activePane: this.activePane,
      splits: { ...this._splits },
      slots: this._slots.map(cloneSlot),
    };
  }

  exportPresetPayload() {
    const windows = [];
    for (let i = 0; i < this._count; i++) {
      const slot = this._slots[i];
      if (!slot.tabs.length) continue;
      const tabs = [];
      let active = 0;
      for (const k of slot.tabs) {
        const doc = this._docs.get(k);
        if (!doc || !doc.labId) continue;
        if (k === slot.activeKey) active = tabs.length;
        tabs.push({
          lab_id: doc.labId,
          kind: doc.kind === 'notebook' ? 'file' : doc.kind,
          target: doc.target || '',
        });
      }
      if (tabs.length) {
        windows.push({ slot: i, active, pinned: Boolean(slot.pinned), tabs });
      }
    }
    return {
      layout: this.layout,
      splits: { ...this._splits },
      windows,
    };
  }

  restoreState(state, resolve) {
    if (!state) return false;
    const layout = normalizeLayoutId(state.layout);
    let rawSlots = null;
    if (Array.isArray(state.slots)) {
      rawSlots = state.slots;
    } else if (Array.isArray(state.slotKeys)) {
      rawSlots = state.slotKeys.map((k, idx) => ({
        tabs: k ? [k] : [],
        activeKey: k || null,
        pinned: Boolean(state.pinnedSlots?.[idx]),
      }));
    } else if (Array.isArray(state.keys)) {
      rawSlots = state.keys.map(k => ({ tabs: k ? [k] : [], activeKey: k || null, pinned: false }));
    }
    if (!rawSlots) return false;

    const nextSlots = Array.from({ length: 6 }, emptySlot);
    const used = new Set();
    let any = false;

    for (let i = 0; i < Math.min(6, rawSlots.length); i++) {
      const src = rawSlots[i];
      const rawTabs = Array.isArray(src?.tabs) ? src.tabs : (src?.activeKey ? [src.activeKey] : []);
      const validKeys = [];
      for (const rk of rawTabs) {
        if (!rk) continue;
        const spec = resolve(rk);
        if (!spec || used.has(spec.key)) continue;
        this._ensureDoc(spec);
        validKeys.push(spec.key);
        used.add(spec.key);
      }
      if (validKeys.length) {
        const wantedActive = src?.activeKey ? resolve(src.activeKey)?.key : null;
        nextSlots[i] = {
          tabs: validKeys,
          activeKey: validKeys.includes(wantedActive) ? wantedActive : validKeys[0],
          pinned: Boolean(src?.pinned),
        };
        any = true;
      }
    }

    const hadRecordedTabs = rawSlots.some(s => (Array.isArray(s?.tabs) && s.tabs.length > 0) || Boolean(s?.activeKey));
    if (!any && (LAYOUT_MAP.get(layout)?.count || 1) <= 1 && !hadRecordedTabs) return false;
    this._forceEmptySlot = !any && hadRecordedTabs;
    this.layout = layout;
    const count = this._count;
    // Merge any slots beyond count into the last visible slot so no tabs are stranded
    for (let i = count; i < 6; i++) {
      if (nextSlots[i].tabs.length) {
        const last = nextSlots[count - 1];
        last.tabs.push(...nextSlots[i].tabs);
        if (!last.activeKey) last.activeKey = last.tabs[0];
        nextSlots[i] = emptySlot();
      }
    }
    this.activePane = Number.isInteger(state.activePane) && state.activePane >= 0 && state.activePane < count
      ? state.activePane : 0;
    this.zoomedPane = null;
    this._slots = nextSlots;
    this._pruneOrphanDocs();

    const srcSplits = state.splits || state.split || {};
    this._splits = { ...DEFAULT_SPLITS };
    for (const [k, v] of Object.entries(srcSplits)) {
      if (Object.hasOwn(DEFAULT_SPLITS, k) && Number.isFinite(v)) {
        this._splits[k] = Math.max(MIN_RATIO, Math.min(MAX_RATIO, Number(v)));
      }
    }
    this._render();
    this._notify();
    return true;
  }

  applyPreset(preset, resolveWindow, { animate = false } = {}) {
    if (!preset || typeof preset !== 'object') return false;
    const rawWindows = Array.isArray(preset.windows) ? preset.windows : [];

    const prepared = [];
    const used = new Set();
    for (const w of rawWindows) {
      const tabSpecs = Array.isArray(w?.tabs) && w.tabs.length ? w.tabs : [w];
      const keys = [];
      for (const t of tabSpecs) {
        const spec = resolveWindow(t);
        if (!spec || used.has(spec.key)) continue;
        keys.push(spec);
        used.add(spec.key);
      }
      if (keys.length) {
        const activeIdx = Number.isInteger(w?.active) && w.active >= 0 && w.active < keys.length ? w.active : 0;
        prepared.push({
          slot: Number.isInteger(w?.slot) && w.slot >= 0 && w.slot < 6 ? w.slot : null,
          pinned: Boolean(w?.pinned),
          specs: keys,
          activeKey: keys[activeIdx].key,
        });
      }
    }

    const run = () => {
      this._endGesture();
      this._hideContextMenu();
      this.zoomedPane = null;
      // If the snapshot/desktop recorded window(s) in single layout, but all their machines are currently down,
      // render the empty slot placeholder ("待放入窗口 1") instead of falling back to the welcome hero!
      this._forceEmptySlot = rawWindows.length > 0 && prepared.length === 0;

      let targetLayout = normalizeLayoutId(preset.layout);
      const maxDeclaredSlot = rawWindows.reduce((mx, w) => (
        Number.isInteger(w?.slot) && w.slot >= 0 && w.slot < 6 ? Math.max(mx, w.slot + 1) : mx
      ), prepared.length);
      if ((LAYOUT_MAP.get(targetLayout)?.count || 1) < maxDeclaredSlot) {
        targetLayout = autoLayoutForCount(maxDeclaredSlot, targetLayout);
      }
      this.layout = targetLayout;
      const maxSlots = this._count;
      const nextSlots = Array.from({ length: 6 }, emptySlot);

      let cursor = 0;
      for (const item of prepared) {
        for (const spec of item.specs) this._ensureDoc(spec);
        const tabKeys = item.specs.map(s => s.key);
        let dest = item.slot !== null && item.slot < maxSlots && nextSlots[item.slot].tabs.length === 0
          ? item.slot
          : -1;
        if (dest === -1) {
          while (cursor < maxSlots && nextSlots[cursor].tabs.length > 0) cursor++;
          dest = cursor < maxSlots ? cursor : (maxSlots - 1);
        }
        if (nextSlots[dest].tabs.length === 0) {
          nextSlots[dest] = { tabs: tabKeys, activeKey: item.activeKey, pinned: item.pinned };
        } else {
          nextSlots[dest].tabs.push(...tabKeys);
        }
      }

      this._slots = nextSlots;
      this._pruneOrphanDocs();
      this._splits = { ...DEFAULT_SPLITS };
      if (preset.splits && typeof preset.splits === 'object') {
        for (const [k, v] of Object.entries(preset.splits)) {
          if (Object.hasOwn(DEFAULT_SPLITS, k) && Number.isFinite(v)) {
            this._splits[k] = Math.max(MIN_RATIO, Math.min(MAX_RATIO, Number(v)));
          }
        }
      }
      if (Number.isInteger(preset.active_pane) && preset.active_pane >= 0 && preset.active_pane < maxSlots) {
        this.activePane = preset.active_pane;
      } else {
        const firstOccupied = this._slots.findIndex(s => s.tabs.length > 0);
        this.activePane = firstOccupied >= 0 && firstOccupied < maxSlots ? firstOccupied : 0;
      }
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    };
    if (animate) this._animateFlip(run);
    else run();
    return true;
  }

  // ---- Document Mount & Tab / Window Management ----

  _ensureDoc({ key, title, url, labId = null, machineId = null, machineName = '', labName = '', kind = 'terminal', target = '' }) {
    if (typeof key !== 'string' || !key.trim()) throw new TypeError('A document key is required');
    if (!this._docs.has(key)) {
      if (!url) throw new TypeError('A document URL is required');
      const href = new URL(url, document.baseURI);
      if (!['http:', 'https:'].includes(href.protocol) || href.username || href.password) {
        throw new TypeError('A document requires an HTTP(S) URL without user information');
      }
      const label = String(title || key);
      const layer = el('div', 'jld-frame-layer');
      layer.hidden = true;
      layer.dataset.jldKey = key;
      if (labId) layer.dataset.jldLab = labId;
      if (target) layer.dataset.jldTarget = target;
      this._root.append(layer); // Permanent mount — never reparented!

      let frame = null;
      let widget = null;
      if (kind === 'terminal' && typeof this.callbacks.mountTerminal === 'function') {
        layer.classList.add('jld-direct-term');
        widget = this.callbacks.mountTerminal(layer, {
          key,
          labId,
          machineName,
          name: target,
          isFresh: href.searchParams.get('fresh') === '1',
          onFocus: () => {
            const loc = this.findDocLocation(key);
            if (loc && loc.slot < this._count) this._activate(loc.slot);
          },
        });
      } else {
        frame = el('iframe', 'jld-frame');
        frame.title = label;
        frame.referrerPolicy = 'no-referrer';
        frame.src = href.href;
        layer.append(frame);
        frameFocus.set(frame, () => {
          const loc = this.findDocLocation(key);
          if (loc && loc.slot < this._count) this._activate(loc.slot);
        });
      }
      const record = {
        key, labId, machineId, machineName, labName, kind, target, title: label,
        href: href.href, layer, frame, widget,
        offline: Boolean(labId && this._offlineLabs.has(labId)),
      };
      this._docs.set(key, record);
      return record;
    }
    const doc = this._docs.get(key);
    if (title !== undefined) {
      doc.title = String(title || key);
      if (doc.frame) doc.frame.title = doc.title;
    }
    if (machineName) doc.machineName = machineName;
    if (labName) doc.labName = labName;
    if (kind) doc.kind = kind;
    if (target) doc.target = target;
    if (url !== undefined) {
      const href = new URL(url, document.baseURI);
      if (!['http:', 'https:'].includes(href.protocol) || href.username || href.password) {
        throw new TypeError('A document requires an HTTP(S) URL without user information');
      }
      if (doc.href !== href.href) {
        doc.href = href.href;
        if (doc.frame) doc.frame.src = href.href;
      }
    }
    return doc;
  }

  _removeKeyFromSlots(key) {
    for (let i = 0; i < 6; i++) {
      const slot = this._slots[i];
      const idx = slot.tabs.indexOf(key);
      if (idx >= 0) {
        slot.tabs.splice(idx, 1);
        if (slot.activeKey === key) {
          slot.activeKey = slot.tabs[Math.min(idx, slot.tabs.length - 1)] || null;
        }
        if (!slot.tabs.length) slot.pinned = false;
        return { slotIndex: i, tabIndex: idx, emptied: slot.tabs.length === 0 };
      }
    }
    return null;
  }

  _compactEmptySlots(focusKey = null) {
    const kept = [];
    for (let i = 0; i < 6; i++) {
      if (this._slots[i].tabs.length > 0) kept.push({ origIndex: i, slot: cloneSlot(this._slots[i]) });
    }
    const compacted = inferCompactLayout(this.layout, kept);
    this._slots = Array.from({ length: 6 }, (_, i) => compacted.slots[i] || emptySlot());
    this.layout = compacted.layout;
    if (this.zoomedPane !== null && !this._slots[this.zoomedPane]?.tabs.length) {
      this.zoomedPane = null;
    }
    if (focusKey) {
      const loc = this.findDocLocation(focusKey);
      if (loc && loc.slot < this._count) {
        this.activePane = loc.slot;
        return;
      }
    }
    this.activePane = Math.max(0, Math.min(this.activePane, Math.max(0, compacted.slots.length - 1)));
  }

  /**
   * Stack/move a document into a specific window's tab bar (Edge Browser Tab style!).
   */
  openInTab(docSpec, targetSlot = this.activePane, insertIndex = null) {
    const doc = this._ensureDoc(docSpec);
    const destSlot = Math.max(0, Math.min(this._count - 1, targetSlot));
    const existing = this.findDocLocation(doc.key);

    // Reorder or activate within the SAME window's tab strip (no layout shift!)
    if (existing && existing.slot === destSlot) {
      const slot = this._slots[destSlot];
      if (insertIndex !== null && insertIndex !== existing.tabIndex) {
        slot.tabs.splice(existing.tabIndex, 1);
        const clamped = Math.max(0, Math.min(slot.tabs.length, insertIndex > existing.tabIndex ? insertIndex - 1 : insertIndex));
        slot.tabs.splice(clamped, 0, doc.key);
      }
      slot.activeKey = doc.key;
      this.activePane = destSlot;
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
      return;
    }

    // Moving from another window OR stacking a newly opened terminal into targetSlot
    const willEmptyOtherSlot = Boolean(existing && existing.slot !== destSlot && this._slots[existing.slot].tabs.length === 1);
    const mutate = () => {
      this._removeKeyFromSlots(doc.key);
      const slot = this._slots[destSlot];
      if (insertIndex !== null && insertIndex >= 0 && insertIndex <= slot.tabs.length) {
        slot.tabs.splice(insertIndex, 0, doc.key);
      } else {
        slot.tabs.push(doc.key);
      }
      slot.activeKey = doc.key;

      if (willEmptyOtherSlot) {
        this._compactEmptySlots(doc.key);
      } else {
        this.activePane = destSlot;
      }
      if (this.zoomedPane !== null) this.zoomedPane = this.activePane;
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    };

    if (willEmptyOtherSlot) this._animateFlip(mutate);
    else mutate();
  }

  /**
   * Open or focus a terminal/file:
   * - Default (`!options.newWindow` and `options.slot === undefined`):
   *   * If already open in any window: switches to that tab & focuses its window (no duplicate creation!).
   *   * If current focused window has tabs: stacks as a new tab in `this.activePane`!
   *   * Otherwise (Welcome stage or empty focused window): opens in `this.activePane`!
   * - `options.stack === true`: explicitly moves/stacks into `options.slot ?? this.activePane` (even if currently in another window).
   * - `options.newWindow === true` (`Shift + Click` or "新建至新窗口" / "移动至新窗口"):
   *   * If already open in a multi-tab window (< 6 windows): splits/moves it out into a new window!
   *   * If not open yet: places in an empty visible slot or tiles open a new window (up to 6 windows)!
   */
  open(docSpec, options = {}) {
    this._forceEmptySlot = false;
    if (options.stack) {
      this.openInTab(docSpec, options.slot ?? this.activePane, options.insertIndex ?? null);
      return;
    }

    const doc = this._ensureDoc(docSpec);
    const existing = this.findDocLocation(doc.key);
    const isCoarseTouch = Boolean(window.matchMedia?.('(pointer: coarse)').matches);

    // Explicit slot placement (e.g. clicking quick chip in an empty slot)
    if (options.slot !== undefined) {
      const dest = Math.max(0, Math.min(5, options.slot));
      this._animateFlip(() => {
        const removed = this._removeKeyFromSlots(doc.key);
        const slot = this._slots[dest];
        slot.tabs.push(doc.key);
        slot.activeKey = doc.key;
        if (dest >= this._count) {
          this.layout = autoLayoutForCount(dest + 1, this.layout);
        } else if (removed?.emptied && removed.slotIndex !== dest) {
          this._compactEmptySlots(doc.key);
          this._render();
          this._notify();
          return;
        }
        this.activePane = dest;
        if (this.zoomedPane !== null) this.zoomedPane = dest;
        this._render();
        this._notify();
      });
      this._scrollSlotIntoView(this.activePane);
      return;
    }

    // `newWindow: true` on an already-open tab in a multi-tab window -> move/split it out into a new window!
    if (options.newWindow && existing && existing.slot < this._count) {
      const srcSlot = this._slots[existing.slot];
      if (srcSlot.tabs.length > 1 && this.openWindowCount < 6) {
        this.openInSplit(doc, 'right', existing.slot);
        this._scrollSlotIntoView(this.activePane);
        return;
      }
    }

    // Already open in a visible window -> switch to that tab & focus!
    if (existing && existing.slot < this._count) {
      const slot = this._slots[existing.slot];
      const tabChanged = slot.activeKey !== doc.key;
      slot.activeKey = doc.key;
      if (this.zoomedPane !== null && this.zoomedPane !== existing.slot) {
        this._animateFlip(() => {
          this.zoomedPane = existing.slot;
          this.activePane = existing.slot;
          this._render();
          this._notify();
        });
      } else {
        this.activePane = existing.slot;
        if (tabChanged) this._render();
        else this._markActive();
        this._notify();
        const card = this._panes[existing.slot].node;
        card.classList.remove('jld-pulse');
        void card.offsetWidth;
        card.classList.add('jld-pulse');
        if (!isCoarseTouch) {
          if (doc.widget) doc.widget.focus();
          else try { doc.frame?.focus({ preventScroll: true }); } catch {}
        }
        this._scrollSlotIntoView(existing.slot);
      }
      return;
    }

    if (existing) this._removeKeyFromSlots(doc.key);

    // Default behavior (`!options.newWindow`): stack into current active window whenever it already has tab(s)!
    const activeSlotObj = this._slots[this.activePane];
    if (!options.newWindow && activeSlotObj && activeSlotObj.tabs.length > 0) {
      this.openInTab(doc, this.activePane, options.insertIndex ?? null);
      this._scrollSlotIntoView(this.activePane);
      return;
    }

    this._animateFlip(() => {
      // 1. Check if activePane or any currently visible slot is empty
      let emptyVisible = this._slots[this.activePane]?.tabs.length === 0 ? this.activePane : -1;
      if (emptyVisible === -1) {
        for (let i = 0; i < this._count; i++) {
          if (this._slots[i].tabs.length === 0) { emptyVisible = i; break; }
        }
      }

      if (emptyVisible >= 0) {
        this._slots[emptyVisible] = { tabs: [doc.key], activeKey: doc.key, pinned: false };
        this.activePane = emptyVisible;
        if (this.zoomedPane !== null) this.zoomedPane = emptyVisible;
        this._render();
        this._notify();
        this._syncVisibleTerminalSizes();
        return;
      }

      // 2. Auto-expand layout up to 6 rounded windows while preserving every window's full tab stack!
      const occupied = [];
      for (let i = 0; i < this._count; i++) {
        if (this._slots[i].tabs.length > 0) occupied.push(cloneSlot(this._slots[i]));
      }
      if (occupied.length < 6) {
        this.zoomedPane = null;
        occupied.push({ tabs: [doc.key], activeKey: doc.key, pinned: false });
        this._slots = Array.from({ length: 6 }, (_, i) => occupied[i] || emptySlot());
        this.layout = autoLayoutForCount(occupied.length, this.layout);
        this.activePane = occupied.length - 1;
        this._render();
        this._notify();
        this._syncVisibleTerminalSizes();
        return;
      }

      // 3. Already 6 windows open: stack cleanly as a new tab in activePane without evicting any window!
      const dest = !this._slots[this.activePane].pinned
        ? this.activePane
        : Math.max(0, this._slots.findIndex((s, idx) => idx < 6 && !s.pinned));
      this._slots[dest].tabs.push(doc.key);
      this._slots[dest].activeKey = doc.key;
      this.activePane = dest;
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    this._scrollSlotIntoView(this.activePane);
  }

  selectTab(slotIndex, key) {
    const slot = this._slots[slotIndex];
    if (!slot || !slot.tabs.includes(key)) return;
    const changed = slot.activeKey !== key || this.activePane !== slotIndex;
    slot.activeKey = key;
    this.activePane = slotIndex;
    if (changed) {
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    }
  }

  /**
   * Close a single tab in a window (UI-only close; remote terminal stays alive!).
   * If other tabs remain in that window, switches to the adjacent tab without moving windows.
   * If it was the last tab in that window, closes that window and smoothly compacts remaining windows.
   */
  closeTab(slotIndex, key) {
    const slot = this._slots[slotIndex];
    if (!slot || !slot.tabs.includes(key)) return false;
    return this.closeDoc(key);
  }

  _pruneOrphanDocs() {
    const openKeys = new Set();
    for (let i = 0; i < 6; i++) {
      for (const k of this._slots[i].tabs) openKeys.add(k);
    }
    for (const [k, doc] of this._docs) {
      if (!openKeys.has(k)) {
        if (doc.frame) frameFocus.delete(doc.frame);
        doc.widget?.dispose?.();
        doc.layer.remove();
        this._docs.delete(k);
      }
    }
  }

  closeSlot(slotIndex) {
    if (slotIndex < 0 || slotIndex >= this._count) return;
    this._animateFlip(() => {
      this._slots[slotIndex] = emptySlot();
      if (this.zoomedPane === slotIndex) this.zoomedPane = null;
      this._compactEmptySlots();
      this._pruneOrphanDocs();
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    this._scrollSlotIntoView(this.activePane);
  }

  closeDoc(key, { destroyFrame = true, silent = false } = {}) {
    const loc = this.findDocLocation(key);
    const willEmptyWindow = Boolean(loc && this._slots[loc.slot].tabs.length === 1);

    const perform = () => {
      const removed = this._removeKeyFromSlots(key);
      if (removed?.emptied) {
        if (this.zoomedPane === removed.slotIndex) this.zoomedPane = null;
        this._compactEmptySlots();
      }
      if (destroyFrame && !this.findDocLocation(key) && this._docs.has(key)) {
        const doc = this._docs.get(key);
        if (doc.frame) frameFocus.delete(doc.frame);
        doc.widget?.dispose?.();
        doc.layer.remove();
        this._docs.delete(key);
      }
      if (!silent) {
        this._render();
        this._notify();
        this._syncVisibleTerminalSizes();
      }
    };

    if (!silent && willEmptyWindow) this._animateFlip(perform);
    else perform();
    return true;
  }

  closeAllWindows() {
    this._forceEmptySlot = false;
    if (!this.openWindowCount && this._count <= 1) return;
    this._animateFlip(() => {
      this.zoomedPane = null;
      this._slots = Array.from({ length: 6 }, emptySlot);
      this.layout = 'single';
      this.activePane = 0;
      this._pruneOrphanDocs();
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    this._scrollSlotIntoView(this.activePane);
  }

  closeLabDocs(labId, destroyFrame = true) {
    const keys = [];
    for (const [k, doc] of this._docs) {
      if (doc.labId === labId && (destroyFrame || this.findDocLocation(k))) keys.push(k);
    }
    if (!keys.length) return 0;
    this._animateFlip(() => {
      for (const k of keys) {
        this._removeKeyFromSlots(k);
        if (destroyFrame && this._docs.has(k)) {
          const doc = this._docs.get(k);
          if (doc.frame) frameFocus.delete(doc.frame);
          doc.widget?.dispose?.();
          doc.layer.remove();
          this._docs.delete(k);
        }
      }
      this._compactEmptySlots();
      this._pruneOrphanDocs();
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    return keys.length;
  }

  closeMachineDocs(machineId) {
    const keys = [];
    for (const [k, doc] of this._docs) {
      if (doc.machineId === machineId && this.findDocLocation(k)) keys.push(k);
    }
    if (!keys.length) return 0;
    this._animateFlip(() => {
      for (const k of keys) this._removeKeyFromSlots(k);
      this._compactEmptySlots();
      this._pruneOrphanDocs();
      this._render();
      this._notify();
    });
    return keys.length;
  }

  forgetLab(labId) {
    this.closeLabDocs(labId, true);
  }

  resumeLabTerminals(labId) {
    this.setLabOffline(labId, false);
  }

  setLabOffline(labId, isOffline, liveTerminalNames = null) {
    const next = Boolean(isOffline);
    if (next) this._offlineLabs.add(labId);
    else this._offlineLabs.delete(labId);
    let changed = false;
    for (const doc of this._docs.values()) {
      if (doc.labId !== labId) continue;
      const gone = !next && doc.kind === 'terminal' && liveTerminalNames instanceof Set && !liveTerminalNames.has(doc.target);
      const docOffline = next || gone;
      if (Boolean(doc.offline) !== docOffline) {
        doc.offline = docOffline;
        changed = true;
      }
      if (doc.kind === 'terminal') {
        if (gone) doc.widget?.markTerminalGone?.();
        else doc.widget?.setMachineOffline?.(next);
      }
    }
    if (changed) this._render();
  }

  setLayout(rawLayout, animate = true) {
    const nextLayout = normalizeLayoutId(rawLayout);
    if (this.layout === nextLayout && this.zoomedPane === null) return;
    const apply = () => {
      this._endGesture();
      this._hideContextMenu();
      this.zoomedPane = null;
      const newCount = LAYOUT_MAP.get(nextLayout).count;
      const activeKeyBefore = this.activeKey;

      const occupied = [];
      for (let i = 0; i < 6; i++) {
        if (this._slots[i].tabs.length > 0) occupied.push(cloneSlot(this._slots[i]));
      }
      const nextSlots = Array.from({ length: 6 }, emptySlot);
      for (let i = 0; i < occupied.length; i++) {
        if (i < newCount) {
          nextSlots[i] = occupied[i];
        } else {
          // Merge overflow windows' tabs into the last visible browser window so zero tabs ever get hidden!
          const last = nextSlots[newCount - 1];
          last.tabs.push(...occupied[i].tabs);
          if (!last.activeKey) last.activeKey = last.tabs[0];
        }
      }
      this._slots = nextSlots;
      this.layout = nextLayout;
      const loc = activeKeyBefore ? this.findDocLocation(activeKeyBefore) : null;
      this.activePane = loc && loc.slot < newCount ? loc.slot : Math.min(this.activePane, newCount - 1);
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    };
    if (animate) this._animateFlip(apply);
    else apply();
  }

  /**
   * Tear off a tab (or open an external item) into its own split browser window!
   */
  openInSplit(docSpec, zone = 'right', targetSlot = this.activePane) {
    const doc = this._ensureDoc(docSpec);
    this._animateFlip(() => {
      const prevLayout = this.layout;
      this.zoomedPane = null;
      const removed = this._removeKeyFromSlots(doc.key);

      const kept = [];
      for (let i = 0; i < this._count; i++) {
        if (this._slots[i].tabs.length > 0) {
          kept.push({ origIndex: i, slot: cloneSlot(this._slots[i]) });
        }
      }

      if (kept.length === 0) {
        this._slots = Array.from({ length: 6 }, emptySlot);
        this._slots[0] = { tabs: [doc.key], activeKey: doc.key, pinned: false };
        this.layout = 'single';
        this.activePane = 0;
      } else if (kept.length < 6) {
        const effective = removed?.emptied
          ? inferCompactLayout(prevLayout, kept)
          : { layout: prevLayout, slots: kept.map(x => x.slot) };
        const targetRef = kept.find(x => x.origIndex === targetSlot)?.slot;
        const anchorIdx = Math.max(0, targetRef ? effective.slots.indexOf(targetRef) : 0);
        const next = resolveSplitInsertion(
          effective.layout,
          effective.slots,
          anchorIdx,
          zone,
          { tabs: [doc.key], activeKey: doc.key, pinned: false },
        );
        this._slots = Array.from({ length: 6 }, (_, i) => next.slots[i] || emptySlot());
        this.layout = next.layout;
        this.activePane = next.activePane;
      } else {
        const dest = Math.min(5, targetSlot);
        this._slots[dest].tabs.push(doc.key);
        this._slots[dest].activeKey = doc.key;
        this.activePane = dest;
      }
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    this._scrollSlotIntoView(this.activePane);
  }

  /**
   * Move an entire browser window (preserving all its tabs) to split an edge of another window.
   */
  moveWindowToSplit(sourceSlot, zone = 'right', targetSlot = this.activePane) {
    if (sourceSlot === targetSlot) return;
    const moving = this._slots[sourceSlot];
    if (!moving?.tabs.length) return;
    this._animateFlip(() => {
      const prevLayout = this.layout;
      this.zoomedPane = null;
      const movingClone = cloneSlot(moving);
      const kept = [];
      for (let i = 0; i < this._count; i++) {
        if (i === sourceSlot) continue;
        if (this._slots[i].tabs.length > 0) {
          kept.push({ origIndex: i, slot: cloneSlot(this._slots[i]) });
        }
      }
      const effective = inferCompactLayout(prevLayout, kept);
      const targetRef = kept.find(x => x.origIndex === targetSlot)?.slot;
      const anchorIdx = Math.max(0, targetRef ? effective.slots.indexOf(targetRef) : 0);
      const next = resolveSplitInsertion(effective.layout, effective.slots, anchorIdx, zone, movingClone);
      this._slots = Array.from({ length: 6 }, (_, i) => next.slots[i] || emptySlot());
      this.layout = next.layout;
      this.activePane = next.activePane;
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    this._scrollSlotIntoView(this.activePane);
  }

  toggleZoom(slotIndex = this.activePane) {
    if (this._count <= 1 && this.zoomedPane === null) return;
    if (!this._slots[slotIndex]?.tabs.length) return;
    this._animateFlip(() => {
      this._hideContextMenu();
      this.zoomedPane = this.zoomedPane === slotIndex ? null : slotIndex;
      if (this.zoomedPane !== null) this.activePane = slotIndex;
      this._render();
      this._notify();
      this._syncVisibleTerminalSizes();
    });
    this._scrollSlotIntoView(this.activePane);
  }

  togglePinPane(slotIndex = this.activePane) {
    const slot = this._slots[slotIndex];
    if (!slot?.tabs.length) return false;
    slot.pinned = !slot.pinned;
    this._render();
    this._notify();
    this.callbacks.onPinChange?.(slotIndex, slot.pinned, this._docs.get(slot.activeKey));
    return slot.pinned;
  }

  reloadDoc(key) {
    const doc = this._docs.get(key);
    if (!doc) return false;
    if (doc.widget) doc.widget.reconnect();
    else if (doc.frame) doc.frame.src = doc.href;
    return true;
  }

  setTerminalFontSize(size) {
    this.setTerminalOptions({ fontSize: size });
  }

  setTerminalOptions(opts) {
    for (const doc of this._docs.values()) {
      if (doc.widget?.setTerminalOptions) doc.widget.setTerminalOptions(opts);
      else if (doc.widget?.setFontSize && opts?.fontSize) doc.widget.setFontSize(opts.fontSize);
      else if (doc.frame && doc.kind === 'terminal') {
        try { doc.frame.contentWindow?.postMessage({ type: 'jlx:term-options', options: opts }, location.origin); } catch {}
      }
    }
  }

  _swapSlots(a, b) {
    if (a === b) return;
    [this._slots[a], this._slots[b]] = [this._slots[b], this._slots[a]];
  }

  _activate(i) {
    if (i < 0 || i >= this._count) return;
    const changed = this.activePane !== i;
    this.activePane = i;
    this._markActive();
    if (changed) this._notify();
  }

  _markActive() {
    this._panes.forEach(({ node }, i) => {
      node.toggleAttribute('data-active', i === this.activePane);
    });
  }

  _notify() {
    this.callbacks.onFocus?.(this.activeKey, this.activePane, this.activeDoc);
    this.callbacks.onStateChange?.();
  }

  // ---- Unified Zero-Distortion Window Motion (All Slots + Zoom + Layout FLIP) ----

  _finishFlip({ skipSync = false } = {}) {
    const state = this._flipState;
    if (!state) return;
    this._flipState = null;
    clearTimeout(state.timer);

    for (const item of state.pinnedChildren) {
      item.child.style.width = '';
      item.child.style.height = '';
    }
    for (const node of state.animatedNodes) {
      node.style.transition = '';
      node.style.transform = '';
      node.style.transformOrigin = '';
      node.style.opacity = '';
      node.style.willChange = '';
      node.classList.remove('jld-flip-hero', 'jld-flip-hero-layer', 'jld-flip-backdrop');
    }
    for (const item of state.snapRects) {
      item.node.style.left = `${item.rect.x}px`;
      item.node.style.top = `${item.rect.y}px`;
      item.node.style.width = `${item.rect.w}px`;
      item.node.style.height = `${item.rect.h}px`;
    }
    for (const node of state.hideOnFinish) {
      node.hidden = true;
    }
    if (!skipSync && !this._disposed) {
      this._syncVisibleTerminalSizes();
    }
  }

  _animateFlip(mutate) {
    if (REDUCED_MOTION() || !this._root.isConnected || this._root.clientWidth === 0) {
      this._finishFlip({ skipSync: true });
      mutate();
      return;
    }

    const rootRect = this._root.getBoundingClientRect();
    const clientLeft = this._root.clientLeft || 0;
    const clientTop = this._root.clientTop || 0;
    const measureViewRect = node => {
      const r = node.getBoundingClientRect();
      return {
        vx: r.left - rootRect.left - clientLeft,
        vy: r.top - rootRect.top - clientTop,
        w: r.width,
        h: r.height,
      };
    };

    const prevZoomed = this.zoomedPane;
    const beforeCards = new Map();
    const beforeLayers = new Map();

    for (let i = 0; i < 6; i++) {
      const p = this._panes[i];
      if (!p.node.hidden && !p.node.classList.contains('jld-flip-backdrop')) {
        const k = this._slots[i].activeKey || `empty:${i}`;
        beforeCards.set(k, { node: p.node, slot: i, rect: measureViewRect(p.node) });
      }
    }
    for (const [key, doc] of this._docs) {
      if (!doc.layer.hidden && !doc.layer.classList.contains('jld-flip-backdrop')) {
        const child = doc.layer.firstElementChild;
        beforeLayers.set(key, {
          node: doc.layer,
          rect: measureViewRect(doc.layer),
          childW: child?.offsetWidth || 0,
          childH: child?.offsetHeight || 0,
        });
      }
    }

    this._finishFlip({ skipSync: true });

    this._inFlipMutate = true;
    try {
      mutate();
    } finally {
      this._inFlipMutate = false;
    }

    const nextZoomed = this.zoomedPane;
    const isZoomIn = prevZoomed === null && nextZoomed !== null;
    const isZoomOut = prevZoomed !== null && nextZoomed === null;
    const isZoomSwitch = prevZoomed !== null && nextZoomed !== null && prevZoomed !== nextZoomed;
    const heroSlot = isZoomIn ? nextZoomed : (isZoomOut ? prevZoomed : null);
    const heroKey = heroSlot !== null ? (this._slots[heroSlot]?.activeKey || `empty:${heroSlot}`) : null;

    const scrollLeft = this._root.scrollLeft || 0;
    const scrollTop = this._root.scrollTop || 0;
    const toTargetRect = node => ({
      x: parseFloat(node.style.left) || 0,
      y: parseFloat(node.style.top) || 0,
      w: parseFloat(node.style.width) || node.offsetWidth,
      h: parseFloat(node.style.height) || node.offsetHeight,
    });

    const animatedNodes = [];
    const pinnedChildren = [];
    const snapRects = [];
    const hideOnFinish = [];
    const geomMoves = [];
    const enterItems = [];
    const exitItems = [];

    const afterCardRects = new Map();
    for (let i = 0; i < 6; i++) {
      const p = this._panes[i];
      if (p.node.hidden) continue;
      const k = this._slots[i].activeKey || `empty:${i}`;
      const next = toTargetRect(p.node);
      if (next.w < 2 || next.h < 2) continue;
      afterCardRects.set(k, next);
      const prev = beforeCards.get(k);
      if (prev && prev.rect.w >= 2 && prev.rect.h >= 2) {
        const start = {
          x: prev.rect.vx + scrollLeft,
          y: prev.rect.vy + scrollTop,
          w: prev.rect.w,
          h: prev.rect.h,
        };
        const moved = Math.abs(start.x - next.x) >= 1 || Math.abs(start.y - next.y) >= 1;
        const resized = Math.abs(start.w - next.w) >= 1 || Math.abs(start.h - next.h) >= 1;
        if (moved || resized) {
          geomMoves.push({ node: p.node, start, next, isHero: k === heroKey, isLayer: false, resized });
        }
      } else {
        enterItems.push({ node: p.node, origin: '50% 50%' });
      }
    }

    for (const [key, doc] of this._docs) {
      if (doc.layer.hidden) continue;
      const next = toTargetRect(doc.layer);
      if (next.w < 2 || next.h < 2) continue;
      const prev = beforeLayers.get(key);
      if (prev && prev.rect.w >= 2 && prev.rect.h >= 2) {
        const start = {
          x: prev.rect.vx + scrollLeft,
          y: prev.rect.vy + scrollTop,
          w: prev.rect.w,
          h: prev.rect.h,
        };
        const moved = Math.abs(start.x - next.x) >= 1 || Math.abs(start.y - next.y) >= 1;
        const resized = Math.abs(start.w - next.w) >= 1 || Math.abs(start.h - next.h) >= 1;
        if (moved || resized) {
          geomMoves.push({
            node: doc.layer,
            start,
            next,
            isHero: key === heroKey,
            isLayer: true,
            resized,
            pinW: prev.childW >= 2 ? prev.childW : start.w,
            pinH: prev.childH >= 2 ? prev.childH : start.h,
          });
        }
      } else {
        const cardRect = afterCardRects.get(key);
        const origin = cardRect
          ? `${(cardRect.x + cardRect.w / 2 - next.x).toFixed(1)}px ${(cardRect.y + cardRect.h / 2 - next.y).toFixed(1)}px`
          : '50% 50%';
        enterItems.push({ node: doc.layer, origin });
      }
    }

    if (isZoomIn || isZoomSwitch) {
      for (const [, prev] of beforeCards) {
        if (!prev.node.isConnected || !prev.node.hidden) continue;
        exitItems.push({
          node: prev.node,
          start: { x: prev.rect.vx + scrollLeft, y: prev.rect.vy + scrollTop, w: prev.rect.w, h: prev.rect.h },
          origin: '50% 50%',
        });
      }
      for (const [key, prev] of beforeLayers) {
        if (!prev.node.isConnected || !prev.node.hidden) continue;
        const cardPrev = beforeCards.get(key);
        const origin = cardPrev
          ? `${(cardPrev.rect.vx + cardPrev.rect.w / 2 - prev.rect.vx).toFixed(1)}px ${(cardPrev.rect.vy + cardPrev.rect.h / 2 - prev.rect.vy).toFixed(1)}px`
          : '50% 50%';
        exitItems.push({
          node: prev.node,
          start: { x: prev.rect.vx + scrollLeft, y: prev.rect.vy + scrollTop, w: prev.rect.w, h: prev.rect.h },
          origin,
        });
      }
    }

    const dividerEnters = [];
    if (isZoomOut) {
      for (const bar of this._dividerPool.values()) {
        if (!bar.hidden) dividerEnters.push(bar);
      }
    }

    if (!geomMoves.length && !enterItems.length && !exitItems.length) return;

    for (const item of geomMoves) {
      const { node, start, next, isHero, isLayer, resized, pinW, pinH } = item;
      if (isHero) {
        node.classList.add(isLayer ? 'jld-flip-hero-layer' : 'jld-flip-hero');
      }
      if (isLayer && resized) {
        const child = node.firstElementChild;
        if (child) {
          child.style.width = `${pinW}px`;
          child.style.height = `${pinH}px`;
          pinnedChildren.push({ child });
        }
      }
      node.style.transition = 'none';
      node.style.left = `${start.x}px`;
      node.style.top = `${start.y}px`;
      node.style.width = `${start.w}px`;
      node.style.height = `${start.h}px`;
      node.style.willChange = 'left, top, width, height';
      animatedNodes.push(node);
      snapRects.push({ node, rect: next });
    }

    for (const item of enterItems) {
      const { node, origin } = item;
      node.style.transition = 'none';
      node.style.transformOrigin = origin;
      node.style.opacity = '0';
      node.style.transform = 'scale(0.972)';
      node.style.willChange = 'transform, opacity';
      animatedNodes.push(node);
    }

    for (const item of exitItems) {
      const { node, start, origin } = item;
      node.hidden = false;
      node.classList.add('jld-flip-backdrop');
      node.style.transition = 'none';
      node.style.left = `${start.x}px`;
      node.style.top = `${start.y}px`;
      node.style.width = `${start.w}px`;
      node.style.height = `${start.h}px`;
      node.style.transformOrigin = origin;
      node.style.opacity = '1';
      node.style.transform = 'scale(1)';
      node.style.willChange = 'transform, opacity';
      animatedNodes.push(node);
      hideOnFinish.push(node);
    }

    for (const bar of dividerEnters) {
      bar.style.transition = 'none';
      bar.style.opacity = '0';
      animatedNodes.push(bar);
    }

    void this._root.offsetWidth;

    const geomTransition = `left ${FLIP_MS}ms ${FLIP_EASE}, top ${FLIP_MS}ms ${FLIP_EASE}, width ${FLIP_MS}ms ${FLIP_EASE}, height ${FLIP_MS}ms ${FLIP_EASE}`;
    for (const item of geomMoves) {
      const { node, next } = item;
      node.style.transition = geomTransition;
      node.style.left = `${next.x}px`;
      node.style.top = `${next.y}px`;
      node.style.width = `${next.w}px`;
      node.style.height = `${next.h}px`;
    }

    const enterTransition = `transform ${FLIP_MS}ms ${FLIP_EASE}, opacity 210ms ease`;
    for (const item of enterItems) {
      item.node.style.transition = enterTransition;
      item.node.style.opacity = '1';
      item.node.style.transform = 'scale(1)';
    }

    const exitTransition = `transform 210ms ${FLIP_EASE}, opacity 190ms ease`;
    for (const item of exitItems) {
      item.node.style.transition = exitTransition;
      item.node.style.opacity = '0';
      item.node.style.transform = 'scale(0.975)';
    }

    for (const bar of dividerEnters) {
      bar.style.transition = 'opacity 220ms ease';
      bar.style.opacity = '1';
    }

    const timer = setTimeout(() => this._finishFlip(), FLIP_MS + 40);
    this._flipState = { timer, animatedNodes, pinnedChildren, snapRects, hideOnFinish };
  }

  // ---- Edge-Style Tabbed Window Card Construction ----

  _makeWindowCard(i) {
    const name = `窗口 ${i + 1}`;
    const node = el('section', 'jld-pane');
    node.dataset.jldSlot = i;
    node.setAttribute('aria-label', name);

    const header = el('div', 'jld-head');

    // Far-left square All-Tabs dropdown button (shared across Desktop & Mobile!)
    const tabsMenuBtn = el('button', 'jld-tabs-menu-btn');
    tabsMenuBtn.type = 'button';
    tabsMenuBtn.title = '展开此窗口全部标签页';
    tabsMenuBtn.setAttribute('aria-label', `${name}全部标签页列表`);
    tabsMenuBtn.setAttribute('aria-haspopup', 'menu');
    tabsMenuBtn.setAttribute('aria-expanded', 'false');
    tabsMenuBtn.append(iconSpan('chevronDown'));
    tabsMenuBtn.addEventListener('pointerdown', e => e.stopPropagation());
    tabsMenuBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (!this._contextMenu.hidden && this._activeTabsMenuSlot === i) {
        this._hideContextMenu();
        return;
      }
      this._activate(i);
      const r = tabsMenuBtn.getBoundingClientRect();
      this._showWindowTabsMenu(r.left, r.bottom + 4, i);
    });

    // Whole-window drag grip (swaps entire multi-tab browser windows!)
    const winGrip = el('button', 'jld-win-grip');
    winGrip.type = 'button';
    winGrip.title = '拖动此把手可移动/交换整个窗口；拖动右侧单个标签页可跨窗口合并或拆分';
    winGrip.setAttribute('aria-label', `拖动${name}`);
    winGrip.append(iconSpan('grip'));
    winGrip.addEventListener('dblclick', () => {
      if (this._slots[i].tabs.length && (this._count > 1 || this.zoomedPane !== null)) this.toggleZoom(i);
    });
    winGrip.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !e.isPrimary || e.pointerType === 'touch' || this._isMobileView()) return;
      this._activate(i);
      if (this._slots[i].tabs.length) {
        this._beginDrag(e, { kind: 'window', sourceSlot: i, key: this._slots[i].activeKey });
      }
    });

    // Edge / Chrome Horizontal Tab Strip
    const tabStrip = el('div', 'jld-tabstrip');
    tabStrip.setAttribute('role', 'tablist');
    tabStrip.setAttribute('aria-label', `${name}标签栏`);

    const tabsBox = el('div', 'jld-tabs');

    const addTabBtn = el('button', 'jld-tab-add');
    addTabBtn.type = 'button';
    addTabBtn.title = '在此窗口叠放新终端标签页';
    addTabBtn.setAttribute('aria-label', `在${name}叠放新标签页`);
    addTabBtn.append(iconSpan('plus'));
    addTabBtn.addEventListener('pointerdown', e => e.stopPropagation());
    addTabBtn.addEventListener('click', e => {
      e.stopPropagation();
      this._activate(i);
      const r = addTabBtn.getBoundingClientRect();
      this._showAddTabMenu(r.left, r.bottom + 4, i);
    });

    const emptyTitle = el('span', 'jld-empty-head-title', `待放入窗口 ${i + 1}`);
    tabStrip.append(tabsBox, addTabBtn, emptyTitle);

    // Dragging empty space on tabStrip moves the whole window; double-click zooms
    tabStrip.addEventListener('dblclick', e => {
      if (e.target.closest('.jld-tab, .jld-tab-add')) return;
      if (this._slots[i].tabs.length && (this._count > 1 || this.zoomedPane !== null)) this.toggleZoom(i);
    });
    tabStrip.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !e.isPrimary || e.pointerType === 'touch' || this._isMobileView()) return;
      if (e.target.closest('.jld-tab, .jld-tab-add')) return;
      this._activate(i);
      if (this._slots[i].tabs.length) {
        this._beginDrag(e, { kind: 'window', sourceSlot: i, key: this._slots[i].activeKey });
      }
    });

    const actions = el('div', 'jld-actions');

    const pinBtn = el('button', 'jld-act jld-pin');
    pinBtn.type = 'button';
    pinBtn.append(iconSpan('pin'));
    pinBtn.addEventListener('pointerdown', e => e.stopPropagation());
    pinBtn.addEventListener('click', e => {
      e.stopPropagation();
      this._activate(i);
      this.togglePinPane(i);
    });

    const zoomBtn = el('button', 'jld-act jld-zoom');
    zoomBtn.type = 'button';
    zoomBtn.append(iconSpan('zoomIn'));
    zoomBtn.addEventListener('pointerdown', e => e.stopPropagation());
    zoomBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.toggleZoom(i);
    });

    const link = el('a', 'jld-act jld-external');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.referrerPolicy = 'no-referrer';
    link.title = '在独立浏览器标签页打开当前页';
    link.append(iconSpan('external'));
    link.addEventListener('pointerdown', e => e.stopPropagation());

    const slotCloseBtn = el('button', 'jld-act jld-close jld-slot-close');
    slotCloseBtn.type = 'button';
    slotCloseBtn.title = '收起此空窗口';
    slotCloseBtn.setAttribute('aria-label', '收起空窗口');
    slotCloseBtn.append(iconSpan('close'));
    slotCloseBtn.addEventListener('pointerdown', e => e.stopPropagation());
    slotCloseBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.closeSlot(i);
    });

    actions.append(pinBtn, zoomBtn, link, slotCloseBtn);
    header.append(tabsMenuBtn, winGrip, tabStrip, actions);
    header.addEventListener('contextmenu', e => {
      if (e.target.closest('.jld-tab')) return;
      e.preventDefault();
      this._activate(i);
      const activeK = this._slots[i].activeKey;
      if (activeK) this._showWindowContextMenu(e.clientX, e.clientY, i, activeK);
      else this._showEmptySlotMenu(e.clientX, e.clientY, i);
    });

    const emptyStage = el('div', 'jld-empty-stage');
    const emptyBtn = el('button', 'jld-empty');
    emptyBtn.type = 'button';
    emptyBtn.setAttribute('aria-label', `选择${name}作为下次打开的位置`);
    const mark = el('span', 'jld-empty-mark');
    mark.append(iconSpan('plus'));
    emptyBtn.append(
      mark,
      el('strong', 'jld-empty-label', `空窗口 ${i + 1}`),
      el('span', 'jld-empty-hint', '点击左侧终端放入此窗口，或从其他窗口拖入标签页'),
    );
    emptyBtn.addEventListener('click', () => {
      this._activate(i);
    });
    const quickBox = el('div', 'jld-quick');
    emptyStage.append(emptyBtn, quickBox);
    emptyStage.addEventListener('contextmenu', e => {
      e.preventDefault();
      this._activate(i);
      this._showEmptySlotMenu(e.clientX, e.clientY, i);
    });

    node.addEventListener('pointerdown', () => this._activate(i));
    node.addEventListener('focusin', () => this._activate(i));
    node.append(header, emptyStage);
    this._root.append(node);

    return {
      node, header, tabsMenuBtn, winGrip, tabStrip, tabsBox, addTabBtn, emptyTitle,
      actions, pinBtn, zoomBtn, link, slotCloseBtn,
      emptyStage, emptyBtn, quickBox,
      renderedTabsSig: '',
    };
  }

  _buildTabElement(slotIndex, key, tabIndex, isActive, totalTabs) {
    const doc = this._docs.get(key);
    const tab = el('div', `jld-tab${isActive ? ' active' : ''}`);
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(isActive));
    tab.tabIndex = isActive ? 0 : -1;
    tab.dataset.jldKey = key;
    tab.dataset.tabIndex = String(tabIndex);
    tab.toggleAttribute('data-offline', Boolean(doc?.offline));
    tab.title = `${doc?.title || key}${doc?.machineName ? ` · ${doc.machineName}` : ''}\n点击切换标签页 · 拖动可移入其他窗口或拆分`;

    if (!doc || doc.kind === 'terminal') {
      tab.append(el('span', 'jld-tab-dot'));
    } else {
      tab.append(iconSpan(doc.kind, 'jld-tab-ico'));
    }

    tab.append(el('span', 'jld-tab-label', doc?.title || key));

    if (doc?.machineName && (isActive || totalTabs <= 2)) {
      const origin = el('span', 'jld-origin-pill', doc.machineName);
      tab.append(origin);
    }

    const closeBtn = el('button', 'jld-tab-close');
    closeBtn.type = 'button';
    closeBtn.title = `关闭「${doc?.title || '标签页'}」（仅关闭窗口标签，远端终端继续运行）`;
    closeBtn.setAttribute('aria-label', `关闭 ${doc?.title || '标签页'}`);
    closeBtn.append(iconSpan('close'));
    closeBtn.addEventListener('pointerdown', e => e.stopPropagation());
    closeBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.closeTab(slotIndex, key);
    });
    tab.append(closeBtn);

    tab.addEventListener('click', e => {
      if (e.target.closest('.jld-tab-close')) return;
      this.selectTab(slotIndex, key);
    });
    tab.addEventListener('auxclick', e => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        this.closeTab(slotIndex, key);
      }
    });
    tab.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.selectTab(slotIndex, key);
      }
    });
    tab.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      this._activate(slotIndex);
      this._showWindowContextMenu(e.clientX, e.clientY, slotIndex, key);
    });
    tab.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !e.isPrimary || e.target.closest('.jld-tab-close')) return;
      if (e.pointerType === 'touch' || this._isMobileView()) return;
      e.stopPropagation();
      this._activate(slotIndex);
      this._beginDrag(e, { kind: 'tab', sourceSlot: slotIndex, tabIndex, key });
    });

    return tab;
  }

  // ---- Popover & Context Menus ----

  _resetTabsMenuExpanded() {
    this._activeTabsMenuSlot = null;
    for (const p of this._panes) {
      p.tabsMenuBtn?.setAttribute('aria-expanded', 'false');
    }
  }

  _showWindowTabsMenu(x, y, slotIndex) {
    const slot = this._slots[slotIndex];
    if (!slot || !slot.tabs.length) return;
    window.dispatchEvent(new CustomEvent('jlx:contextmenu', { detail: { source: 'dock' } }));
    this._resetTabsMenuExpanded();
    this._activeTabsMenuSlot = slotIndex;
    this._panes[slotIndex]?.tabsMenuBtn?.setAttribute('aria-expanded', 'true');

    const menu = this._contextMenu;
    menu.replaceChildren();
    menu.append(el('div', 'jld-ctx-head', `窗口 ${slotIndex + 1} · 共 ${slot.tabs.length} 个标签页`));

    for (const key of slot.tabs) {
      const doc = this._docs.get(key);
      const isCurrent = key === slot.activeKey;
      const row = el('div', `jld-tab-menu-row${isCurrent ? ' is-current' : ''}`);

      const main = el('button', 'jld-ctx-item jld-tab-menu-main');
      main.type = 'button';
      main.setAttribute('role', 'menuitemradio');
      main.setAttribute('aria-checked', String(isCurrent));
      if (!doc || doc.kind === 'terminal') {
        main.append(el('span', `jld-tab-menu-dot${isCurrent && !doc?.offline ? ' active' : ''}`));
      } else {
        main.append(iconSpan(doc.kind, 'jld-ctx-ico'));
      }
      main.append(el('span', 'jld-ctx-item-text', doc?.title || key));
      if (doc?.machineName) {
        main.append(el('small', 'jld-ctx-sub', doc.machineName));
      }
      main.onclick = () => {
        this._hideContextMenu();
        this.selectTab(slotIndex, key);
      };

      const closeBtn = el('button', 'jld-tab-menu-close');
      closeBtn.type = 'button';
      closeBtn.title = `关闭「${doc?.title || '标签页'}」`;
      closeBtn.setAttribute('aria-label', `关闭 ${doc?.title || '标签页'}`);
      closeBtn.append(iconSpan('close'));
      closeBtn.onclick = e => {
        e.stopPropagation();
        const prevCount = this._count;
        this.closeTab(slotIndex, key);
        if (this._count === prevCount && this._slots[slotIndex]?.tabs.length > 0) {
          this._showWindowTabsMenu(x, y, slotIndex);
        } else {
          this._hideContextMenu();
        }
      };

      row.append(main, closeBtn);
      menu.append(row);
    }

    this._positionContextMenu(x, y);
  }

  _showAddTabMenu(x, y, slotIndex) {
    this._resetTabsMenuExpanded();
    this._hideSubContextMenu();
    window.dispatchEvent(new CustomEvent('jlx:contextmenu', { detail: { source: 'dock' } }));
    const menu = this._contextMenu;
    menu.replaceChildren();
    menu.append(el('div', 'jld-ctx-head', `叠放标签页至窗口 ${slotIndex + 1}`));

    const items = this.callbacks.getQuickAddItems?.(slotIndex) || [];
    if (!items.length) {
      const hint = el('div', 'jld-ctx-head', '可从左侧栏拖入或点击终端');
      hint.style.borderBottom = '0';
      menu.append(hint);
    } else {
      for (const entry of items) {
        if (entry.sep) {
          menu.append(el('hr', 'jld-ctx-sep'));
          continue;
        }
        const hasSub = Array.isArray(entry.children) && entry.children.length > 0;
        const btn = el('button', `jld-ctx-item${hasSub ? ' has-submenu' : ''}`);
        btn.type = 'button';
        btn.setAttribute('role', 'menuitem');
        btn.disabled = Boolean(entry.disabled);
        btn.append(iconSpan(entry.icon || 'terminal', 'jld-ctx-ico'), el('span', 'jld-ctx-item-text', entry.label));
        if (entry.sub) btn.append(el('small', 'jld-ctx-sub', entry.sub));
        if (hasSub) {
          btn.setAttribute('aria-haspopup', 'menu');
          btn.setAttribute('aria-expanded', 'false');
          btn.append(iconSpan('chevronRight', 'jld-ctx-caret'));
          btn.addEventListener('pointerenter', () => {
            if (!btn.disabled) this._showSubContextMenu(btn, entry);
          });
          btn.onclick = e => {
            e.stopPropagation();
            if (!btn.disabled) this._showSubContextMenu(btn, entry);
          };
        } else {
          btn.addEventListener('pointerenter', () => this._hideSubContextMenu());
          btn.onclick = () => {
            this._hideContextMenu();
            entry.action?.();
          };
        }
        menu.append(btn);
      }
    }
    this._positionContextMenu(x, y);
  }

  _showSubContextMenu(triggerBtn, entry) {
    const sub = this._subContextMenu;
    if (this._subTriggerBtn && this._subTriggerBtn !== triggerBtn) {
      this._subTriggerBtn.classList.remove('is-sub-open');
      this._subTriggerBtn.setAttribute('aria-expanded', 'false');
    }
    this._subTriggerBtn = triggerBtn;
    triggerBtn.classList.add('is-sub-open');
    triggerBtn.setAttribute('aria-expanded', 'true');

    sub.replaceChildren();
    if (entry.subHeader) sub.append(el('div', 'jld-ctx-head', entry.subHeader));
    for (const child of entry.children || []) {
      if (child.sep) {
        sub.append(el('hr', 'jld-ctx-sep'));
        continue;
      }
      const btn = el('button', 'jld-ctx-item');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.disabled = Boolean(child.disabled);
      btn.append(iconSpan(child.icon || 'terminal', 'jld-ctx-ico'), el('span', 'jld-ctx-item-text', child.label));
      if (child.sub) btn.append(el('small', 'jld-ctx-sub', child.sub));
      btn.onclick = e => {
        e.stopPropagation();
        this._hideContextMenu();
        child.action?.();
      };
      sub.append(btn);
    }

    sub.hidden = false;
    const rootRect = this._root.getBoundingClientRect();
    const menuRect = this._contextMenu.getBoundingClientRect();
    const btnRect = triggerBtn.getBoundingClientRect();
    const scrollY = this._root.scrollTop || 0;
    const viewW = this._root.clientWidth || rootRect.width;
    const viewH = this._root.clientHeight || rootRect.height;
    const sw = sub.offsetWidth || 196;
    const sh = sub.offsetHeight || 160;
    const rightLeft = menuRect.right - rootRect.left + 4;
    const leftSide = menuRect.left - rootRect.left - sw - 4;
    const left = (rightLeft + sw + 8 <= viewW)
      ? rightLeft
      : (leftSide >= 8 ? leftSide : Math.max(8, viewW - sw - 8));
    const rawTop = btnRect.top - rootRect.top - 4;
    const top = Math.max(8, Math.min(rawTop, Math.max(8, viewH - sh - 8)));
    sub.style.left = `${left}px`;
    sub.style.top = `${scrollY + top}px`;
  }

  _hideSubContextMenu() {
    if (this._subTriggerBtn) {
      this._subTriggerBtn.classList.remove('is-sub-open');
      this._subTriggerBtn.setAttribute('aria-expanded', 'false');
      this._subTriggerBtn = null;
    }
    this._subContextMenu.hidden = true;
  }

  _showWindowContextMenu(x, y, slotIndex, key) {
    this._resetTabsMenuExpanded();
    const doc = this._docs.get(key);
    if (!doc) return;
    const slot = this._slots[slotIndex];
    window.dispatchEvent(new CustomEvent('jlx:contextmenu', { detail: { source: 'dock' } }));
    const menu = this._contextMenu;
    menu.replaceChildren();
    menu.append(el('div', 'jld-ctx-head', doc.machineName ? `${doc.title} · ${doc.machineName}` : doc.title));

    const item = (label, iconName, action, { danger = false, disabled = false } = {}) => {
      const btn = el('button', `jld-ctx-item${danger ? ' danger' : ''}`);
      btn.type = 'button';
      btn.disabled = disabled;
      btn.setAttribute('role', 'menuitem');
      btn.append(iconSpan(iconName, 'jld-ctx-ico'), el('span', 'jld-ctx-item-text', label));
      btn.onclick = () => { this._hideContextMenu(); action(); };
      return btn;
    };

    if (slot.tabs.length > 1 && this.openWindowCount < 6) {
      menu.append(item('移动至新窗口', 'splitRight', () => this.openInSplit(doc, 'right', slotIndex)));
    }
    if (this._count > 1) {
      for (let dest = 0; dest < this._count; dest++) {
        if (dest === slotIndex) continue;
        menu.append(item(`移动至窗口 ${dest + 1}`, 'workspace', () => this.openInTab(doc, dest)));
      }
    }
    menu.append(
      item(slot.pinned ? '取消固定' : '固定窗口', 'pin', () => this.togglePinPane(slotIndex)),
      item(this.zoomedPane === slotIndex ? '还原大小' : '最大化', this.zoomedPane === slotIndex ? 'zoomOut' : 'zoomIn', () => this.toggleZoom(slotIndex), { disabled: this._count <= 1 && this.zoomedPane === null }),
      item('重连所属机器', 'refresh', () => {
        if (this.callbacks.onReconnectLab && doc.labId) this.callbacks.onReconnectLab(doc.labId);
        else this.reloadDoc(key);
      }),
      item('独立页打开 ↗', 'external', () => window.open(doc.href, '_blank', 'noopener,noreferrer')),
      el('hr', 'jld-ctx-sep'),
      item('关闭标签页', 'close', () => this.closeTab(slotIndex, key)),
    );
    if (slot.tabs.length > 1) {
      menu.append(
        item('关闭其他标签', 'close', () => {
          slot.tabs = [key];
          slot.activeKey = key;
          this._pruneOrphanDocs();
          this._render();
          this._notify();
          this._syncVisibleTerminalSizes();
        }),
        item('关闭整窗', 'close', () => this.closeSlot(slotIndex)),
      );
    }
    this._positionContextMenu(x, y);
  }

  _showEmptySlotMenu(x, y, slotIndex) {
    this._resetTabsMenuExpanded();
    window.dispatchEvent(new CustomEvent('jlx:contextmenu', { detail: { source: 'dock' } }));
    const menu = this._contextMenu;
    menu.replaceChildren();
    menu.append(el('div', 'jld-ctx-head', `切换窗口布局（窗口 ${slotIndex + 1}）`));
    for (const l of SNAP_LAYOUTS.slice(0, 9)) {
      const btn = el('button', 'jld-ctx-item');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.disabled = this.layout === l.id;
      btn.append(iconSpan('workspace', 'jld-ctx-ico'), el('span', 'jld-ctx-item-text', l.label));
      btn.onclick = () => { this._hideContextMenu(); this.setLayout(l.id); };
      menu.append(btn);
    }
    this._positionContextMenu(x, y);
  }

  _positionContextMenu(x, y) {
    this._hideSubContextMenu();
    const menu = this._contextMenu;
    menu.hidden = false;
    const rootRect = this._root.getBoundingClientRect();
    const scrollY = this._root.scrollTop || 0;
    const viewW = this._root.clientWidth || rootRect.width;
    const viewH = this._root.clientHeight || rootRect.height;
    const mw = menu.offsetWidth || 224;
    const mh = menu.offsetHeight || 260;
    const relX = x - rootRect.left;
    const relY = y - rootRect.top;
    const left = (relX + mw + 8 <= viewW) ? Math.max(8, relX) : Math.max(8, relX - mw);
    const top = (relY + mh + 8 <= viewH) ? Math.max(8, relY) : Math.max(8, relY - mh);
    menu.style.left = `${left}px`;
    menu.style.top = `${scrollY + top}px`;
  }

  _hideContextMenu() {
    this._hideSubContextMenu();
    this._contextMenu.hidden = true;
    this._resetTabsMenuExpanded();
  }

  // ---- Draggable Splitters ----

  _getOrCreateDivider(key, axis) {
    if (!this._dividerPool.has(key)) {
      const bar = el('div', `jld-divider jld-divider-${axis}`);
      bar.tabIndex = 0;
      bar.dataset.splitKey = key;
      bar.setAttribute('role', 'separator');
      bar.setAttribute('aria-orientation', axis === 'x' ? 'vertical' : 'horizontal');
      bar.setAttribute('aria-label', axis === 'x' ? '调整窗口左右比例' : '调整窗口上下比例');
      bar.setAttribute('aria-valuemin', String(MIN_RATIO));
      bar.setAttribute('aria-valuemax', String(MAX_RATIO));
      bar.title = '拖动调整窗口大小，双击恢复均分';
      bar.addEventListener('dblclick', () => this._animateSplitReset(key));
      bar.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !e.isPrimary) return;
        this._beginSplitDrag(e, key, axis, Number(bar.dataset.span) || 400);
      });
      this._root.append(bar);
      this._dividerPool.set(key, bar);
    }
    const bar = this._dividerPool.get(key);
    bar.className = `jld-divider jld-divider-${axis}`;
    bar.setAttribute('aria-orientation', axis === 'x' ? 'vertical' : 'horizontal');
    return bar;
  }

  _setSplitValue(key, rawValue, notify = true) {
    let val = Math.round(rawValue * 10) / 10;
    if (key === 'x1') val = Math.max(MIN_RATIO, Math.min(this._splits.x2 - MIN_GAP_3, val));
    else if (key === 'x2') val = Math.max(this._splits.x1 + MIN_GAP_3, Math.min(MAX_RATIO, val));
    else if (key === 'y1') val = Math.max(MIN_RATIO, Math.min(this._splits.y2 - MIN_GAP_3, val));
    else if (key === 'y2') val = Math.max(this._splits.y1 + MIN_GAP_3, Math.min(MAX_RATIO, val));
    else val = Math.max(MIN_RATIO, Math.min(MAX_RATIO, val));

    this._splits[key] = val;
    this._layoutGeometry();
    if (notify) this.callbacks.onStateChange?.();
  }

  _animateSplitReset(key) {
    const target = DEFAULT_SPLITS[key] ?? 50;
    if (REDUCED_MOTION()) {
      this._setSplitValue(key, target);
      return;
    }
    cancelAnimationFrame(this._splitAnim);
    const start = this._splits[key];
    const t0 = performance.now();
    const step = now => {
      const p = Math.min(1, (now - t0) / 210);
      const eased = 1 - Math.pow(1 - p, 3);
      this._setSplitValue(key, start + (target - start) * eased, p === 1);
      if (p < 1) this._splitAnim = requestAnimationFrame(step);
    };
    this._splitAnim = requestAnimationFrame(step);
  }

  _beginSplitDrag(event, key, axis, span) {
    this._finishFlip({ skipSync: true });
    this._endGesture();
    cancelAnimationFrame(this._splitAnim);
    const owner = event.currentTarget;
    const listeners = new AbortController();
    const gesture = {
      type: 'resize', key, axis, span: Math.max(40, span),
      initial: this._splits[key],
      startX: event.clientX, startY: event.clientY,
      owner, id: event.pointerId, listeners, pending: null,
    };
    this._gesture = gesture;
    this._root.dataset.resizing = axis;
    owner.setPointerCapture(gesture.id);
    const opts = { signal: listeners.signal };

    owner.addEventListener('pointermove', e => {
      if (e.pointerId !== gesture.id) return;
      const delta = axis === 'x' ? (e.clientX - gesture.startX) : (e.clientY - gesture.startY);
      gesture.pending = gesture.initial + (delta / gesture.span) * 100;
      if (!this._raf) {
        this._raf = requestAnimationFrame(() => {
          this._raf = 0;
          if (this._gesture === gesture && gesture.pending !== null) {
            this._setSplitValue(key, gesture.pending, false);
          }
        });
      }
    }, opts);

    const finish = e => {
      if (e.pointerId !== gesture.id) return;
      if (gesture.pending !== null) this._setSplitValue(key, gesture.pending, true);
      this._endGesture();
      this._syncVisibleTerminalSizes();
    };
    owner.addEventListener('pointerup', finish, opts);
    owner.addEventListener('pointercancel', finish, opts);
    owner.addEventListener('lostpointercapture', finish, opts);
  }

  // ---- Drag & Drop: Tabs Across Browser Windows, Whole-Window Swap, & Sidebar Items ----

  startExternalDrag(event, externalDoc, opts = {}) {
    if (!opts.immediate && (event.button !== 0 || !event.isPrimary)) return;
    this._beginDrag(event, { kind: 'external', doc: externalDoc, owner: opts.owner || null, immediate: Boolean(opts.immediate) });
  }

  _beginDrag(event, payload) {
    this._endGesture();
    this._hideContextMenu();
    const owner = payload.owner || event.currentTarget;
    const listeners = new AbortController();
    const gesture = {
      type: 'drag', ...payload,
      owner, id: event.pointerId, listeners,
      startX: event.clientX, startY: event.clientY,
      curX: event.clientX, curY: event.clientY,
      moved: false, ghost: null, dropTarget: null,
    };
    this._gesture = gesture;
    try { owner.setPointerCapture(gesture.id); } catch {}
    const opts = { signal: listeners.signal };

    const tick = () => {
      this._raf = 0;
      if (this._gesture !== gesture || !gesture.moved) return;
      if (gesture.ghost) {
        gesture.ghost.style.transform = `translate3d(${gesture.curX + 14}px, ${gesture.curY + 14}px, 0)`;
      }
      gesture.dropTarget = this._computeDropTarget(gesture);
      this._renderDropPreview(gesture.dropTarget);
      if (gesture.ghostSub) {
        const hint = gesture.dropTarget?.slide?.badge || gesture.dropTarget?.label || gesture.defaultSub || '';
        gesture.ghostSub.textContent = hint;
        gesture.ghostSub.hidden = !hint;
      }
    };

    const activateDrag = (clientX, clientY) => {
      gesture.moved = true;
      this._root.dataset.arranging = gesture.kind;
      gesture.ghost = this._createGhost(gesture);
      gesture.ghost.style.transform = `translate3d(${clientX + 14}px, ${clientY + 14}px, 0)`;
      document.body.append(gesture.ghost);
      if (gesture.kind === 'window') this._panes[gesture.sourceSlot].node.dataset.dragging = '';
      else if (gesture.kind === 'tab') owner.classList.add('jld-tab-dragging');
    };

    if (payload.immediate) {
      activateDrag(event.clientX, event.clientY);
      tick();
    }

    owner.addEventListener('pointermove', e => {
      if (e.pointerId !== gesture.id) return;
      gesture.curX = e.clientX;
      gesture.curY = e.clientY;
      if (!gesture.moved) {
        if (Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY) < 6) return;
        activateDrag(e.clientX, e.clientY);
      }
      if (!this._raf) this._raf = requestAnimationFrame(tick);
    }, opts);

    owner.addEventListener('pointerup', e => {
      if (e.pointerId !== gesture.id) return;
      const moved = gesture.moved;
      const target = moved ? (gesture.dropTarget || this._computeDropTarget(gesture)) : null;
      this._endGesture();
      if (moved && target) {
        this._commitDrop(gesture, target);
      } else if (!moved && gesture.kind === 'tab') {
        this.selectTab(gesture.sourceSlot, gesture.key);
      }
    }, opts);

    const cancel = e => { if (e.pointerId === gesture.id) this._endGesture(); };
    owner.addEventListener('pointercancel', cancel, opts);
    owner.addEventListener('lostpointercapture', cancel, opts);
  }

  _createGhost(gesture) {
    const ghost = el('div', 'jld-drag-ghost');
    if (gesture.kind === 'window') {
      const slot = this._slots[gesture.sourceSlot];
      const doc = this._docs.get(slot.activeKey);
      ghost.append(
        iconSpan('workspace', 'jld-ghost-ico'),
        el('span', 'jld-ghost-title', doc?.title || `窗口 ${gesture.sourceSlot + 1}`),
      );
      if (slot.tabs.length > 1) ghost.append(el('span', 'jld-ghost-sub', `整窗 ${slot.tabs.length} 个标签页`));
      else if (doc?.machineName) ghost.append(el('span', 'jld-ghost-sub', doc.machineName));
      return ghost;
    }
    const doc = gesture.kind === 'external' ? gesture.doc : this._docs.get(gesture.key);
    ghost.append(
      iconSpan(doc?.kind || 'terminal', 'jld-ghost-ico'),
      el('span', 'jld-ghost-title', doc?.title || '标签页'),
    );
    const sub = el('span', 'jld-ghost-sub', doc?.machineName || '');
    sub.hidden = !doc?.machineName;
    ghost.append(sub);
    gesture.ghostSub = sub;
    gesture.defaultSub = doc?.machineName || '';
    return ghost;
  }

  /**
   * Compute untransformed tab layout geometry inside `tabsBox` so CSS `translate3d(...)` sliding animations
   * never cause hit-test feedback oscillation!
   */
  _measureUntransformedTabs(slotIndex) {
    const tabsBox = this._panes[slotIndex].tabsBox;
    const boxRect = tabsBox.getBoundingClientRect();
    const tabNodes = Array.from(tabsBox.querySelectorAll('.jld-tab'));
    const metrics = tabNodes.map(node => {
      const left = boxRect.left + (node.offsetLeft - tabsBox.offsetLeft) - tabsBox.scrollLeft;
      const width = node.offsetWidth;
      return { node, left, width, center: left + width / 2 };
    });
    return { tabsBox, boxRect, metrics };
  }

  _computeSameWindowReorder(slotIndex, srcIdx, clientX, rootRect) {
    const { boxRect, metrics } = this._measureUntransformedTabs(slotIndex);
    const n = metrics.length;
    if (n <= 1 || srcIdx < 0 || srcIdx >= n) return null;
    const gapPx = 2;
    let destPos = 0;
    for (let k = 0; k < n; k++) {
      if (k === srcIdx) continue;
      if (metrics[k].center < clientX) destPos++;
    }
    const dragW = metrics[srcIdx].width;
    const shift = dragW + gapPx;
    const shifts = new Array(n).fill(0);
    if (destPos > srcIdx) {
      for (let k = srcIdx + 1; k <= destPos; k++) shifts[k] = -shift;
    } else if (destPos < srcIdx) {
      for (let k = destPos; k < srcIdx; k++) shifts[k] = shift;
    }

    let gapLeft = metrics[0].left;
    let seenOther = 0;
    for (let k = 0; k < n && seenOther < destPos; k++) {
      if (k === srcIdx) continue;
      gapLeft += metrics[k].width + gapPx;
      seenOther++;
    }
    const clampedLeft = Math.max(boxRect.left, Math.min(gapLeft, boxRect.right - Math.min(dragW, 72)));
    const slotW = Math.max(56, Math.min(dragW, boxRect.right - clampedLeft));

    return {
      mode: 'reorder-tab',
      slot: slotIndex,
      destPos,
      insertIndex: destPos > srcIdx ? destPos + 1 : destPos,
      slide: {
        metrics,
        shifts,
        slotRect: {
          x: clampedLeft - rootRect.left,
          y: boxRect.top - rootRect.top + 4,
          w: slotW,
        },
        badge: `第 ${destPos + 1} 位`,
      },
      label: `移至第 ${destPos + 1} 位`,
    };
  }

  _computeCrossWindowTabInsert(slotIndex, clientX, rootRect) {
    const { boxRect, metrics } = this._measureUntransformedTabs(slotIndex);
    const m = metrics.length;
    const gapPx = 2;
    const previewW = 84;
    let insertIndex = 0;
    for (let k = 0; k < m; k++) {
      if (metrics[k].center < clientX) insertIndex++;
    }
    const shifts = metrics.map((_, k) => (k >= insertIndex ? previewW + gapPx : 0));
    const rawLeft = m === 0
      ? boxRect.left
      : insertIndex < m
        ? metrics[insertIndex].left
        : metrics[m - 1].left + metrics[m - 1].width + gapPx;
    const clampedLeft = Math.max(boxRect.left, Math.min(rawLeft, boxRect.right - 64));
    const slotW = Math.max(58, Math.min(previewW, boxRect.right - clampedLeft + 24));
    return {
      insertIndex,
      slide: {
        metrics,
        shifts,
        slotRect: {
          x: clampedLeft - rootRect.left,
          y: boxRect.top - rootRect.top + 4,
          w: slotW,
        },
        badge: `第 ${insertIndex + 1} 位`,
      },
    };
  }

  _clearTabSlidePreview() {
    if (this._slidingTabNodes.length) {
      for (const node of this._slidingTabNodes) {
        node.style.transform = '';
      }
      this._slidingTabNodes = [];
    }
    this._tabInsertMarker.hidden = true;
    this._lastTabMarkerRowY = null;
  }

  _applyTabSlidePreview(slide) {
    const nextNodes = slide.metrics.map(m => m.node);
    for (const oldNode of this._slidingTabNodes) {
      if (!nextNodes.includes(oldNode)) oldNode.style.transform = '';
    }
    this._slidingTabNodes = nextNodes;
    slide.metrics.forEach((m, idx) => {
      const dx = slide.shifts[idx] || 0;
      m.node.style.transform = dx ? `translate3d(${dx}px, 0, 0)` : '';
    });
    const jumpInstant = this._tabInsertMarker.hidden
      || this._lastTabMarkerRowY == null
      || Math.abs(this._lastTabMarkerRowY - slide.slotRect.y) > 8;
    if (jumpInstant) this._tabInsertMarker.style.transition = 'none';
    this._tabInsertMarker.hidden = false;
    this._tabInsertMarker.style.transform = `translate3d(${slide.slotRect.x}px, ${slide.slotRect.y}px, 0)`;
    this._tabInsertMarker.style.width = `${slide.slotRect.w}px`;
    this._tabInsertBadge.textContent = slide.badge;
    this._lastTabMarkerRowY = slide.slotRect.y;
    if (jumpInstant) {
      void this._tabInsertMarker.offsetWidth;
      this._tabInsertMarker.style.transition = '';
    }
  }

  _computeEdgeSplitTarget(i, r, relX, relY, x, y, mode, edgeFrac = 0.22, labelVerb = '新建窗口') {
    const rx = (x - r.left) / Math.max(1, r.width);
    const ry = (y - r.top) / Math.max(1, r.height);
    const bodyTop = r.top + 46;
    const bodyH = Math.max(1, r.height - 46);
    const bodyRy = (y - bodyTop) / bodyH;
    const candidates = [];
    if (rx > 1 - edgeFrac) {
      candidates.push({
        dist: 1 - rx,
        target: { mode, targetSlot: i, zone: 'right', rect: { x: relX + r.width / 2, y: relY, w: r.width / 2, h: r.height }, label: `向右${labelVerb}` },
      });
    }
    if (rx < edgeFrac) {
      candidates.push({
        dist: rx,
        target: { mode, targetSlot: i, zone: 'left', rect: { x: relX, y: relY, w: r.width / 2, h: r.height }, label: `向左${labelVerb}` },
      });
    }
    if (ry > 1 - edgeFrac) {
      candidates.push({
        dist: 1 - ry,
        target: { mode, targetSlot: i, zone: 'bottom', rect: { x: relX, y: relY + r.height / 2, w: r.width, h: r.height / 2 }, label: `向下${labelVerb}` },
      });
    }
    if (bodyRy >= 0 && bodyRy < edgeFrac) {
      candidates.push({
        dist: bodyRy,
        target: { mode, targetSlot: i, zone: 'top', rect: { x: relX, y: relY, w: r.width, h: r.height / 2 }, label: `向上${labelVerb}` },
      });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.dist - b.dist);
    return candidates[0].target;
  }

  _computeDropTarget(gesture) {
    const rootRect = this._root.getBoundingClientRect();
    const x = gesture.curX, y = gesture.curY;
    if (x < rootRect.left || x > rootRect.right || y < rootRect.top || y > rootRect.bottom) return null;

    if (!this._welcomeStage.hidden) {
      return {
        mode: 'welcome',
        rect: { x: 14, y: 14, w: rootRect.width - 28, h: rootRect.height - 28 },
        label: '新建窗口',
      };
    }

    for (let i = 0; i < this._count; i++) {
      if (this.zoomedPane !== null && i !== this.zoomedPane) continue;
      const p = this._panes[i];
      if (p.node.hidden) continue;
      const r = p.node.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;

      const relX = r.left - rootRect.left;
      const relY = r.top - rootRect.top;
      const inHeader = y <= r.top + 46;
      const slot = this._slots[i];

      // 1. Whole-Window Drag (from .jld-win-grip): edge-split to rearrange layout, or center/header to swap!
      if (gesture.kind === 'window') {
        if (i === gesture.sourceSlot) return null;
        if (!inHeader && slot.tabs.length > 0) {
          const edge = this._computeEdgeSplitTarget(i, r, relX, relY, x, y, 'move-split', 0.24, '分屏');
          if (edge) return edge;
        }
        return {
          mode: 'swap-window',
          slot: i,
          rect: { x: relX, y: relY, w: r.width, h: r.height },
          label: slot.tabs.length ? `与窗口 ${i + 1} 交换` : `移至窗口 ${i + 1}`,
        };
      }

      // 2. Edge-Browser Single Tab Drag (from .jld-tab)
      if (gesture.kind === 'tab') {
        const srcTabs = this._slots[gesture.sourceSlot].tabs;
        if (i === gesture.sourceSlot) {
          if (srcTabs.length <= 1) return null;
          if (inHeader) {
            return this._computeSameWindowReorder(i, gesture.tabIndex, x, rootRect);
          }
          // Tear off tab to outer split edge when source window has >= 2 tabs!
          if (this.openWindowCount < 6) {
            const edge = this._computeEdgeSplitTarget(i, r, relX, relY, x, y, 'tear-split', 0.26, '新建窗口');
            if (edge) return edge;
          }
          return null;
        }

        // Dragging a tab onto ANOTHER browser window -> Edge-split or stack into that window's tab bar!
        if (!slot.tabs.length) {
          return {
            mode: 'empty-slot',
            slot: i,
            rect: { x: relX, y: relY, w: r.width, h: r.height },
            label: `移入窗口 ${i + 1}`,
          };
        }
        if (!inHeader && (this.openWindowCount < 6 || srcTabs.length === 1)) {
          const edge = this._computeEdgeSplitTarget(i, r, relX, relY, x, y, 'tear-split', 0.22, '分屏');
          if (edge) return edge;
        }
        if (inHeader) {
          const cross = this._computeCrossWindowTabInsert(i, x, rootRect);
          return {
            mode: 'stack-tab',
            slot: i,
            insertIndex: cross.insertIndex,
            slide: cross.slide,
            rect: { x: relX, y: relY, w: r.width, h: r.height },
            label: `移入窗口 ${i + 1} 标签栏 · 第 ${cross.insertIndex + 1} 位`,
          };
        }
        return {
          mode: 'stack-tab',
          slot: i,
          insertIndex: slot.tabs.length,
          rect: { x: relX, y: relY, w: r.width, h: r.height },
          label: `移入窗口 ${i + 1} 标签栏 · 第 ${slot.tabs.length + 1} 位`,
        };
      }

      // 3. External Sidebar Drag (Terminal or File dragged from left/right sidebar)
      if (!slot.tabs.length) {
        return {
          mode: 'empty-slot',
          slot: i,
          rect: { x: relX, y: relY, w: r.width, h: r.height },
          label: `放入窗口 ${i + 1}`,
        };
      }
      if (!inHeader && this.openWindowCount < 6) {
        const edge = this._computeEdgeSplitTarget(i, r, relX, relY, x, y, 'split', 0.22, '新建窗口');
        if (edge) return edge;
      }
      if (inHeader) {
        const cross = this._computeCrossWindowTabInsert(i, x, rootRect);
        return {
          mode: 'stack-tab',
          slot: i,
          insertIndex: cross.insertIndex,
          slide: cross.slide,
          rect: { x: relX, y: relY, w: r.width, h: r.height },
          label: `窗口 ${i + 1} · 第 ${cross.insertIndex + 1} 位`,
        };
      }
      return {
        mode: 'stack-tab',
        slot: i,
        insertIndex: slot.tabs.length,
        rect: { x: relX, y: relY, w: r.width, h: r.height },
        label: `叠放至窗口 ${i + 1} · 第 ${slot.tabs.length + 1} 位`,
      };
    }
    return null;
  }

  _renderDropPreview(target) {
    if (!target) {
      this._dropIndicator.hidden = true;
      this._clearTabSlidePreview();
      return;
    }
    if (target.slide) {
      this._applyTabSlidePreview(target.slide);
      // For pure tab-strip sliding reorder/insert, keep the main window body uncluttered and let the sliding tabs + orange slot shine!
      if (target.mode === 'reorder-tab') {
        this._dropIndicator.hidden = true;
        return;
      }
    } else {
      this._clearTabSlidePreview();
    }
    this._dropIndicator.hidden = false;
    this._dropIndicator.style.transform = `translate3d(${target.rect.x}px, ${target.rect.y}px, 0)`;
    this._dropIndicator.style.width = `${target.rect.w}px`;
    this._dropIndicator.style.height = `${target.rect.h}px`;
    this._dropBadge.textContent = target.label;
  }

  _commitDrop(gesture, target) {
    if (gesture.kind === 'window') {
      if (target.mode === 'move-split') {
        this.moveWindowToSplit(gesture.sourceSlot, target.zone, target.targetSlot);
        return;
      }
      if (target.mode === 'swap-window') {
        this._animateFlip(() => {
          this._swapSlots(gesture.sourceSlot, target.slot);
          this.activePane = target.slot;
          this._render();
          this._notify();
        });
      }
      return;
    }

    if (gesture.kind === 'tab') {
      const doc = this._docs.get(gesture.key);
      if (!doc) return;
      if (target.mode === 'reorder-tab') {
        if (target.destPos !== gesture.tabIndex) {
          this.openInTab(doc, target.slot, target.insertIndex);
        } else {
          this.selectTab(gesture.sourceSlot, gesture.key);
        }
      } else if (target.mode === 'stack-tab') {
        this.openInTab(doc, target.slot, target.insertIndex);
      } else if (target.mode === 'empty-slot') {
        this.open(doc, { slot: target.slot });
      } else if (target.mode === 'tear-split') {
        this.openInSplit(doc, target.zone, target.targetSlot);
      }
      return;
    }

    if (gesture.kind === 'external') {
      if (target.mode === 'welcome') {
        this.open(gesture.doc);
      } else if (target.mode === 'empty-slot') {
        this.open(gesture.doc, { slot: target.slot });
      } else if (target.mode === 'stack-tab') {
        this.openInTab(gesture.doc, target.slot, target.insertIndex);
      } else if (target.mode === 'split') {
        this.openInSplit(gesture.doc, target.zone, target.targetSlot);
      }
      this.callbacks.onExternalDrop?.(gesture.doc);
    }
  }

  _endGesture() {
    const gesture = this._gesture;
    if (!gesture) return;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    gesture.listeners.abort();
    try {
      if (gesture.owner?.hasPointerCapture?.(gesture.id)) gesture.owner.releasePointerCapture(gesture.id);
    } catch {}
    gesture.owner?.classList?.remove('jld-tab-dragging');
    if (gesture.ghost) gesture.ghost.remove();
    this._gesture = null;
    delete this._root.dataset.arranging;
    delete this._root.dataset.resizing;
    this._dropIndicator.hidden = true;
    this._clearTabSlidePreview();
    for (const p of this._panes) delete p.node.dataset.dragging;
  }

  // ---- Render & Geometry ----

  refreshEmptyPanes() {
    if (!this._welcomeStage.hidden) {
      this.callbacks.renderWelcomeStage?.(this._welcomeStage);
    }
    for (let i = 0; i < this._count; i++) {
      const p = this._panes[i];
      if (!p.node.hidden && !this._slots[i].tabs.length) {
        this.callbacks.renderEmptyQuick?.(i, p.quickBox);
      }
    }
  }

  _render() {
    const anySlotVisible = this._count > 1 || this._slots[0].tabs.length > 0 || Boolean(this._forceEmptySlot);
    this._welcomeStage.hidden = anySlotVisible;
    if (!anySlotVisible) {
      this.callbacks.renderWelcomeStage?.(this._welcomeStage);
    }

    const isZoomed = this.zoomedPane !== null && this._slots[this.zoomedPane]?.tabs.length > 0;
    this._root.dataset.layout = isZoomed ? 'single' : this.layout;
    this._root.toggleAttribute('data-zoomed', isZoomed);

    for (let i = 0; i < 6; i++) {
      const p = this._panes[i];
      const slot = this._slots[i];
      const visible = anySlotVisible && (isZoomed ? i === this.zoomedPane : i < this._count);
      p.node.hidden = !visible;
      if (!visible) {
        if (p.renderedTabsSig && !(isZoomed && i < this._count && slot.tabs.length > 0)) {
          p.renderedTabsSig = '';
          p.tabsBox.replaceChildren();
        }
        continue;
      }

      const activeDoc = slot.activeKey ? this._docs.get(slot.activeKey) : null;
      const isTerm = Boolean(activeDoc && activeDoc.kind === 'terminal');
      p.node.dataset.kind = activeDoc ? activeDoc.kind : 'empty';
      p.node.toggleAttribute('data-terminal-win', isTerm);
      p.node.toggleAttribute('data-pinned', Boolean(slot.pinned && activeDoc));

      if (slot.tabs.length > 0 && activeDoc) {
        p.tabsMenuBtn.hidden = false;
        p.tabsMenuBtn.title = `展开此窗口全部标签页（共 ${slot.tabs.length} 个）`;
        p.winGrip.hidden = false;
        p.tabsBox.hidden = false;
        p.tabsBox.toggleAttribute('data-multi', slot.tabs.length > 1);
        p.tabsBox.toggleAttribute('data-crowded', slot.tabs.length >= 3);
        p.addTabBtn.hidden = false;
        p.emptyTitle.hidden = true;

        // Rebuild tab pills cleanly when signature changes
        const sig = `${slot.activeKey}|${slot.tabs.map(k => {
          const d = this._docs.get(k);
          return `${k}:${d?.title || ''}:${d?.machineName || ''}:${d?.offline ? 1 : 0}`;
        }).join(';;')}`;

        if (p.renderedTabsSig !== sig) {
          p.renderedTabsSig = sig;
          const frag = document.createDocumentFragment();
          slot.tabs.forEach((k, idx) => {
            frag.append(this._buildTabElement(i, k, idx, k === slot.activeKey, slot.tabs.length));
          });
          p.tabsBox.replaceChildren(frag);
          queueMicrotask(() => {
            const activeTab = p.tabsBox.querySelector('.jld-tab.active');
            if (!activeTab || p.tabsBox.scrollWidth <= p.tabsBox.clientWidth) return;
            const boxR = p.tabsBox.getBoundingClientRect();
            const tabR = activeTab.getBoundingClientRect();
            if (tabR.left < boxR.left) p.tabsBox.scrollLeft -= (boxR.left - tabR.left);
            else if (tabR.right > boxR.right) p.tabsBox.scrollLeft += (tabR.right - boxR.right);
          });
        }

        p.pinBtn.hidden = false;
        p.pinBtn.setAttribute('aria-pressed', String(Boolean(slot.pinned)));
        p.pinBtn.title = slot.pinned ? '已锁定此窗口位置（点击取消锁定）' : '锁定此窗口位置 (Pin)';
        p.pinBtn.setAttribute('aria-label', slot.pinned ? `取消 Pin 窗口 ${i + 1}` : `Pin 窗口 ${i + 1}`);

        const canZoom = this._count > 1 || isZoomed;
        p.zoomBtn.hidden = !canZoom;
        const zoomedThis = this.zoomedPane === i;
        p.zoomBtn.setAttribute('aria-pressed', String(zoomedThis));
        p.zoomBtn.title = zoomedThis ? '还原多窗口布局 (Alt+M)' : '放大此窗口 (Alt+M)';
        p.zoomBtn.setAttribute('aria-label', zoomedThis ? '还原布局' : '放大窗口');
        p.zoomBtn.replaceChildren(iconSpan(zoomedThis ? 'zoomOut' : 'zoomIn'));

        p.link.hidden = false;
        p.link.href = activeDoc.href;
        p.slotCloseBtn.hidden = true;
        p.emptyStage.hidden = true;
      } else {
        p.renderedTabsSig = '';
        p.tabsBox.replaceChildren();
        p.tabsMenuBtn.hidden = true;
        p.winGrip.hidden = true;
        p.tabsBox.hidden = true;
        p.addTabBtn.hidden = true;
        p.emptyTitle.hidden = false;
        p.emptyTitle.textContent = `待放入窗口 ${i + 1}`;
        p.pinBtn.hidden = true;
        p.zoomBtn.hidden = true;
        p.link.hidden = true;
        p.slotCloseBtn.hidden = this._count <= 1;
        p.emptyStage.hidden = false;
        this.callbacks.renderEmptyQuick?.(i, p.quickBox);
      }
    }

    this._markActive();
    this._layoutGeometry();
  }

  syncAllTerminalSizes(force = false) {
    this._syncVisibleTerminalSizes(force);
  }

  _syncVisibleTerminalSizes(force = false) {
    requestAnimationFrame(() => {
      if (this._disposed) return;
      for (const doc of this._docs.values()) {
        if (!doc.layer.hidden && doc.kind === 'terminal') {
          if (doc.widget) doc.widget.syncRemoteSize(force);
          else try { doc.frame?.contentWindow?.postMessage({ type: 'jlx:sync-size' }, location.origin); } catch {}
        }
      }
    });
  }

  _layoutGeometry() {
    if (!this._inFlipMutate) this._finishFlip({ skipSync: true });
    const W = this._root.clientWidth;
    const H = this._root.clientHeight;
    const anySlotVisible = this._count > 1 || this._slots[0].tabs.length > 0 || Boolean(this._forceEmptySlot);
    const isZoomed = this.zoomedPane !== null && this._slots[this.zoomedPane]?.tabs.length > 0;
    const isMobile = this._isMobileView(W);
    const headH = 36;

    // Mobile Single-Column Vertical Waterfall:
    // Regardless of the desktop 2D split layout (cols-2, cols-3, quad, left-1-right-3, grid-6),
    // mobile renders all visible windows in a clean single-column vertical flow that scrolls downward
    // without mutating `this.layout` or `_splits`.
    if (isMobile) {
      const pad = 6;
      const gap = 10;
      const visibleIndices = [];
      if (anySlotVisible) {
        for (let i = 0; i < 6; i++) {
          if (!this._panes[i].node.hidden) visibleIndices.push(i);
        }
      }
      const isWaterfall = visibleIndices.length >= 2;
      this._root.toggleAttribute('data-mobile-waterfall', isWaterfall);
      const availW = Math.max(40, (this._root.clientWidth || W || 378) - pad * 2);
      const stageH = Math.max(120, H || 600);
      const singleH = Math.max(120, stageH - pad * 2);
      const waterfallCardH = Math.max(360, Math.min(540, Math.round(stageH * 0.76)));
      const emptyCardH = 176;

      const visibleDocRects = new Map();
      let yCursor = pad;
      for (const i of visibleIndices) {
        const p = this._panes[i];
        const hasContent = this._slots[i].tabs.length > 0 && Boolean(this._slots[i].activeKey);
        const cardH = isWaterfall ? (hasContent ? waterfallCardH : emptyCardH) : singleH;
        const r = { x: pad, y: yCursor, w: availW, h: cardH };
        p.node.style.left = `${r.x}px`;
        p.node.style.top = `${r.y}px`;
        p.node.style.width = `${r.w}px`;
        p.node.style.height = `${r.h}px`;

        const activeKey = this._slots[i].activeKey;
        if (activeKey && this._docs.has(activeKey)) {
          visibleDocRects.set(activeKey, {
            x: r.x + 1,
            y: r.y + headH,
            w: Math.max(0, r.w - 2),
            h: Math.max(0, r.h - headH - 1),
          });
        }
        yCursor += cardH + gap;
      }

      if (isWaterfall) {
        const totalH = Math.max(stageH, yCursor - gap + pad);
        this._waterfallSpacer.hidden = false;
        this._waterfallSpacer.style.top = `${totalH - 1}px`;
      } else {
        this._waterfallSpacer.hidden = true;
        if (this._root.scrollTop) this._root.scrollTop = 0;
      }

      for (const [key, doc] of this._docs) {
        const r = visibleDocRects.get(key);
        if (r) {
          doc.layer.hidden = false;
          doc.layer.style.left = `${r.x}px`;
          doc.layer.style.top = `${r.y}px`;
          doc.layer.style.width = `${r.w}px`;
          doc.layer.style.height = `${r.h}px`;
          doc.widget?.setVisible?.(true);
        } else {
          doc.layer.hidden = true;
          doc.widget?.setVisible?.(false);
        }
      }
      for (const bar of this._dividerPool.values()) bar.hidden = true;
      return;
    }

    this._root.removeAttribute('data-mobile-waterfall');
    this._waterfallSpacer.hidden = true;

    const pad = 8;
    const gap = 8;

    const activeLayout = isZoomed ? 'single' : this.layout;
    const { rects, handles } = computeSnapGeometry(activeLayout, this._splits, W || 800, H || 600, pad, gap);

    const visibleDocRects = new Map();

    for (let i = 0; i < 6; i++) {
      const p = this._panes[i];
      if (p.node.hidden || !anySlotVisible) continue;
      const r = isZoomed ? rects[0] : rects[i];
      if (!r) continue;
      p.node.style.left = `${r.x}px`;
      p.node.style.top = `${r.y}px`;
      p.node.style.width = `${r.w}px`;
      p.node.style.height = `${r.h}px`;

      const activeKey = this._slots[i].activeKey;
      const contentW = Math.max(0, r.w - 2);
      const contentH = Math.max(0, r.h - headH - 1);
      if (activeKey && this._docs.has(activeKey)) {
        visibleDocRects.set(activeKey, {
          x: r.x + 1,
          y: r.y + headH,
          w: contentW,
          h: contentH,
        });
      }
      for (const k of this._slots[i].tabs) {
        if (k !== activeKey) {
          const bgDoc = this._docs.get(k);
          if (bgDoc?.kind === 'terminal') bgDoc.widget?.syncSlotSize?.(contentW, contentH);
        }
      }
    }

    for (const [key, doc] of this._docs) {
      const r = visibleDocRects.get(key);
      if (r) {
        doc.layer.hidden = false;
        doc.layer.style.left = `${r.x}px`;
        doc.layer.style.top = `${r.y}px`;
        doc.layer.style.width = `${r.w}px`;
        doc.layer.style.height = `${r.h}px`;
        doc.widget?.setVisible?.(true);
      } else {
        doc.layer.hidden = true;
        doc.widget?.setVisible?.(false);
      }
    }

    const activeHandleKeys = new Set();
    if (anySlotVisible && !isZoomed) {
      for (const h of handles) {
        activeHandleKeys.add(h.key);
        const bar = this._getOrCreateDivider(h.key, h.axis);
        bar.hidden = false;
        bar.dataset.span = String(h.span);
        bar.style.left = `${h.x}px`;
        bar.style.top = `${h.y}px`;
        bar.style.width = `${h.w}px`;
        bar.style.height = `${h.h}px`;
        const val = Math.round(this._splits[h.key] * 10) / 10;
        bar.setAttribute('aria-valuenow', String(val));
      }
    }
    for (const [k, bar] of this._dividerPool) {
      if (!activeHandleKeys.has(k)) bar.hidden = true;
    }
  }
}

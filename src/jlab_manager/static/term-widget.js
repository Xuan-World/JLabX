const SEQUENCES = {
  ESC: '\x1b',
  TAB: '\t',
  CTRL_C: '\x03',
  CTRL_D: '\x04',
  CTRL_L: '\x0c',
  UP: '\x1b[A',
  DOWN: '\x1b[B',
  RIGHT: '\x1b[C',
  LEFT: '\x1b[D',
  HOME: '\x1b[H',
  END: '\x1b[F',
  PGUP: '\x1b[5~',
  PGDN: '\x1b[6~',
  ENTER: '\r',
};

const HUD_SVGS = {
  lock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7.2" width="9" height="6.3" rx="1.2"/><path d="M5.5 7.2V5.2a2.5 2.5 0 0 1 5 0v2"/></svg>',
  unlock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7.2" width="9" height="6.3" rx="1.2"/><path d="M5.5 7.2V5.2a2.5 2.5 0 0 1 4.8-1"/></svg>',
  keypad: '<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="14" height="10" rx="1.5"/><path d="M5 7.5h1M8.5 7.5h1M12 7.5h1M5 10.5h8"/></svg>',
  toBottom: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.8v7.6M4.7 7.4L8 10.7l3.3-3.3M3.5 13.2h9"/></svg>',
  offline: '<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5.5" width="20" height="7" rx="1.6"/><rect x="4" y="15.5" width="12.5" height="7" rx="1.6"/><circle cx="8" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="19" r="1.1" fill="currentColor" stroke="none"/><path d="M19.5 16.5l5 5M24.5 16.5l-5 5" stroke="#fb923c" stroke-width="1.9"/></svg>',
};

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform || '');
let preferHttpTransport = false;
const httpSwitchListeners = new Set();

function activateGlobalHttpFallback() {
  if (preferHttpTransport) return;
  preferHttpTransport = true;
  for (const listener of [...httpSwitchListeners]) {
    try { listener(); } catch {}
  }
}

// Single shared HTTP Long-Polling connection across all active HTTP terminals.
// Keeps browser long-polling usage at <= 1 connection (well below HTTP/1.1 6-socket cap)
// while simultaneously receiving output and keeping every active session alive.
const sharedHttpPoller = (() => {
  const entries = new Map(); // sid -> { onPayload(entry), onError(code) }
  let running = false;
  let ctrl = null;
  let inflightSids = new Set();

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (entries.size > 0) {
        const batchSids = [...entries.keys()];
        inflightSids = new Set(batchSids);
        ctrl = new AbortController();
        const url = `/api/v1/terminals/http/poll?sids=${encodeURIComponent(batchSids.join(','))}&wait=10`;
        let res;
        try {
          res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
        } catch {
          const aborted = ctrl?.signal?.aborted;
          ctrl = null;
          inflightSids = new Set();
          if (aborted || entries.size === 0) continue;
          for (const sid of batchSids) {
            const h = entries.get(sid);
            if (h) {
              entries.delete(sid);
              h.onError(1006);
            }
          }
          continue;
        }
        ctrl = null;
        inflightSids = new Set();
        if (!res.ok) {
          const code = res.status === 403 ? 1008 : 1006;
          for (const sid of batchSids) {
            const h = entries.get(sid);
            if (h) {
              entries.delete(sid);
              h.onError(code);
            }
          }
          continue;
        }
        const data = await res.json().catch(() => null);
        const sessions = data?.sessions && typeof data.sessions === 'object' ? data.sessions : null;
        if (!sessions) {
          for (const sid of batchSids) {
            const h = entries.get(sid);
            if (h) {
              entries.delete(sid);
              h.onError(1006);
            }
          }
          continue;
        }
        for (const sid of batchSids) {
          const h = entries.get(sid);
          if (!h) continue;
          const entry = sessions[sid];
          if (!entry) continue;
          h.onPayload(entry);
        }
      }
    } finally {
      ctrl = null;
      inflightSids = new Set();
      running = false;
      if (entries.size > 0) queueMicrotask(() => { void pump(); });
    }
  }

  return {
    register(sid, handler) {
      entries.set(sid, handler);
      if (!running) void pump();
    },
    unregister(sid) {
      entries.delete(sid);
      if (entries.size === 0) {
        try { ctrl?.abort(); } catch {}
      }
    },
    isInflight(sid) {
      return running && inflightSids.has(sid);
    },
    isRunning() {
      return running;
    },
  };
})();

export const MIN_TERM_FONT = 10;
export const MAX_TERM_FONT = 24;
export const DEFAULT_TERM_FONT = 14;

export const TERM_FONT_PRESETS = [
  {
    id: 'jupyter-native',
    label: '系统默认等宽 (JupyterLab 原生)',
    value: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
  },
  {
    id: 'plex-jetbrains',
    label: 'IBM Plex Mono / JetBrains Mono',
    value: '"IBM Plex Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  },
  {
    id: 'sf-menlo',
    label: 'SF Mono / Menlo (macOS)',
    value: 'SFMono-Regular, "SF Mono", Menlo, Monaco, ui-monospace, monospace',
  },
  {
    id: 'cascadia-consolas',
    label: 'Cascadia Mono / Consolas',
    value: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
  },
  {
    id: 'fira-source',
    label: 'Fira Code / Source Code Pro',
    value: '"Fira Code", "Source Code Pro", ui-monospace, monospace',
  },
];

export const DEFAULT_TERM_SETTINGS = {
  fontSize: DEFAULT_TERM_FONT,
  fontFamilyId: 'plex-jetbrains',
  lineHeight: 1.0,
  cursorStyle: 'block',
  cursorBlink: true,
  copyOnSelect: true,
  canvasRenderer: true,
  scrollback: 5000,
};

export function clampFontSize(val, fallback = DEFAULT_TERM_FONT) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(MIN_TERM_FONT, Math.min(MAX_TERM_FONT, Math.round(n))) : fallback;
}

export function resolveFontFamily(fontFamilyId) {
  const found = TERM_FONT_PRESETS.find(p => p.id === fontFamilyId);
  return found ? found.value : TERM_FONT_PRESETS[1].value;
}

export function normalizeTermSettings(raw = {}, isMobile = false) {
  const fallbackSize = isMobile ? 13 : DEFAULT_TERM_FONT;
  const lh = Number(raw.lineHeight);
  const sb = Number(raw.scrollback);
  return {
    fontSize: raw.fontSize ? clampFontSize(raw.fontSize, fallbackSize) : fallbackSize,
    fontFamilyId: TERM_FONT_PRESETS.some(p => p.id === raw.fontFamilyId) ? raw.fontFamilyId : DEFAULT_TERM_SETTINGS.fontFamilyId,
    lineHeight: Number.isFinite(lh) && lh >= 1.0 && lh <= 1.5 ? Math.round(lh * 100) / 100 : DEFAULT_TERM_SETTINGS.lineHeight,
    cursorStyle: ['block', 'bar', 'underline'].includes(raw.cursorStyle) ? raw.cursorStyle : DEFAULT_TERM_SETTINGS.cursorStyle,
    cursorBlink: raw.cursorBlink !== undefined ? Boolean(raw.cursorBlink) : DEFAULT_TERM_SETTINGS.cursorBlink,
    copyOnSelect: raw.copyOnSelect !== undefined ? Boolean(raw.copyOnSelect) : DEFAULT_TERM_SETTINGS.copyOnSelect,
    canvasRenderer: raw.canvasRenderer !== undefined ? Boolean(raw.canvasRenderer) : DEFAULT_TERM_SETTINGS.canvasRenderer,
    scrollback: Number.isFinite(sb) && sb >= 500 && sb <= 50000 ? Math.round(sb) : DEFAULT_TERM_SETTINGS.scrollback,
  };
}

function execCopyFallback(text) {
  let ok = false;
  const prevActive = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;';
  document.body.append(ta);
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  try { ok = Boolean(document.execCommand('copy')); } catch {}
  ta.remove();
  try { prevActive?.focus?.({ preventScroll: true }); } catch {}
  return ok;
}

export function copyToClipboard(text) {
  if (!text) return Promise.resolve(false);
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => execCopyFallback(text));
  }
  return Promise.resolve(execCopyFallback(text));
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Detect a long-running full-screen `tmux` / TUI initial preopen_buffer dump whose initial `\x1b[?1049h`
 * rolled off Jupyter Server Terminado's 1000-chunk deque, and restore `\x1b[?1049h` so xterm.js enters
 * the true Alternate Screen Buffer instead of creating a broken normal-buffer scrollback.
 */
function ensureInitialAlternateScreen(chunk) {
  if (!chunk || chunk.length < 256) return chunk;
  if (/\x1b\[\?(?:[0-9;]*;)?(?:47|1047|1049)(?:;[0-9;]*)*[hl]/.test(chunk)) return chunk;
  const decRe = /\x1b\[\?([0-9;]+)([hl])/g;
  const modes = {};
  let m;
  while ((m = decRe.exec(chunk)) !== null) {
    for (const num of m[1].split(';')) modes[num] = m[2];
  }
  const mouseOn = modes['1000'] === 'h' || modes['1002'] === 'h' || modes['1003'] === 'h';
  if (mouseOn && /\x1b\[\d+;\d+[Hr]/.test(chunk)) {
    return '\x1b[?1049h' + chunk;
  }
  return chunk;
}

export function createTerminalWidget(container, {
  labId,
  name,
  machineName = '',
  initialOffline = false,
  fontSize = null,
  termSettings = null,
  onFocus = null,
  onCopied = null,
  checkReconnect = null,
} = {}) {
  const isMobileOrTouch = window.innerWidth <= 680
    || (matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches);
  let settings = normalizeTermSettings(
    termSettings || (fontSize ? { fontSize } : {}),
    isMobileOrTouch,
  );
  let sizeLocked = isMobileOrTouch;
  let knownRemoteCols = 0;
  let knownRemoteRows = 0;
  let inferredRemoteCols = 0;
  let inferredRemoteRows = 0;
  let mobileZoomFont = null;
  const DEFAULT_LOCKED_MOBILE_COLS = 80;
  const DEFAULT_LOCKED_MOBILE_ROWS = 28;
  const MIN_MOBILE_AUTO_FONT = 7;
  const MIN_PINCH_FONT = 4.5;
  const MAX_PINCH_FONT = 26;
  const LONG_PRESS_COPY_MS = 500;
  let disposed = false;

  const root = el('div', 'jlt-widget');
  const stage = el('div', 'term-stage');
  const host = el('div', 'jlt-host');

  const hud = el('div', 'term-hud');
  hud.dataset.state = 'connecting';
  const statusDot = el('span', 'term-dot');
  statusDot.dataset.state = 'connecting';
  const statusEl = el('span', 'jlt-status', '正在连接…');
  statusEl.setAttribute('role', 'status');

  const reconnectBtn = el('button', 'jlt-reconnect', '重新连接');
  reconnectBtn.type = 'button';
  reconnectBtn.hidden = true;

  const lockBtn = el('button', 'hud-icon');
  lockBtn.type = 'button';
  lockBtn.setAttribute('aria-label', '锁定远端终端尺寸');
  lockBtn.innerHTML = HUD_SVGS.lock;

  const toggleKeypadBtn = el('button', 'hud-icon jlt-toggle-keypad');
  toggleKeypadBtn.type = 'button';
  toggleKeypadBtn.setAttribute('aria-pressed', 'false');
  toggleKeypadBtn.title = '显示或隐藏快捷虚拟键盘';
  toggleKeypadBtn.setAttribute('aria-label', '快捷虚拟键盘');
  toggleKeypadBtn.innerHTML = HUD_SVGS.keypad;

  const scrollBottomBtn = el('button', 'hud-icon jlt-scroll-bottom');
  scrollBottomBtn.type = 'button';
  scrollBottomBtn.title = '一键跳到最下方';
  scrollBottomBtn.setAttribute('aria-label', '一键跳到最下方');
  scrollBottomBtn.innerHTML = HUD_SVGS.toBottom;

  const offlineView = el('div', 'term-offline-view');
  offlineView.hidden = true;
  const offlineIco = el('div', 'term-offline-ico');
  offlineIco.setAttribute('aria-hidden', 'true');
  offlineIco.innerHTML = HUD_SVGS.offline;
  const defaultOfflineSub = machineName ? `${machineName} 暂不可达 · 在左侧机器栏重连后自动恢复` : '在左侧机器栏重连后自动恢复';
  const offlineTitle = el('strong', 'term-offline-title', '机器已断连');
  const offlineSub = el('span', 'term-offline-sub', defaultOfflineSub);
  offlineView.append(offlineIco, offlineTitle, offlineSub);

  const selectOverlay = el('div', 'term-select-overlay');
  selectOverlay.hidden = true;
  const selectHead = el('div', 'term-select-head');
  const selectTip = el('span', '', '自由选字复制（原生）');
  const selectActions = el('div', 'term-select-actions');
  const selectCopyLineBtn = el('button', '', '复制该行');
  selectCopyLineBtn.type = 'button';
  const selectDoneBtn = el('button', 'term-select-done', '完成');
  selectDoneBtn.type = 'button';
  selectActions.append(selectCopyLineBtn, selectDoneBtn);
  selectHead.append(selectTip, selectActions);
  const selectBody = el('pre', 'term-select-body');
  selectOverlay.append(selectHead, selectBody);

  hud.append(statusDot, statusEl, reconnectBtn, lockBtn, toggleKeypadBtn, scrollBottomBtn);
  stage.append(host, offlineView, selectOverlay, hud);

  // Mobile / Touch Virtual Keypad
  const keypad = el('section', 'keypad');
  keypad.setAttribute('aria-label', '终端快捷键盘');
  keypad.hidden = true;

  const quickForm = el('form', 'quick-form');
  quickForm.autocomplete = 'off';
  const quickInput = el('input', 'jlt-quick-input');
  quickInput.type = 'text';
  quickInput.placeholder = '输入命令后发送…';
  quickInput.autocapitalize = 'none';
  quickInput.autocomplete = 'off';
  quickInput.spellcheck = false;
  quickInput.setAttribute('aria-label', '快捷命令输入框');
  const quickSend = el('button', 'quick-send', '发送 ↵');
  quickSend.type = 'submit';
  quickForm.append(quickInput, quickSend);

  const row1 = el('div', 'key-row key-row-primary');
  const makeVKey = (label, { seq, raw, cls = '', aria } = {}) => {
    const b = el('button', `vkey${cls ? ' ' + cls : ''}`, label);
    b.type = 'button';
    if (seq) b.dataset.seq = seq;
    if (raw) b.dataset.raw = raw;
    if (aria) b.setAttribute('aria-label', aria);
    return b;
  };
  const ctrlBtn = makeVKey('CTRL', { cls: 'vkey-mod' });
  ctrlBtn.setAttribute('aria-pressed', 'false');
  const altBtn = makeVKey('ALT', { cls: 'vkey-mod' });
  altBtn.setAttribute('aria-pressed', 'false');

  row1.append(
    makeVKey('ESC', { seq: 'ESC' }),
    makeVKey('TAB', { seq: 'TAB' }),
    ctrlBtn,
    altBtn,
    makeVKey('^C', { seq: 'CTRL_C', cls: 'vkey-danger' }),
    el('span', 'key-spacer'),
    makeVKey('←', { seq: 'LEFT', cls: 'vkey-arrow', aria: '左箭头' }),
    makeVKey('↑', { seq: 'UP', cls: 'vkey-arrow', aria: '上箭头' }),
    makeVKey('↓', { seq: 'DOWN', cls: 'vkey-arrow', aria: '下箭头' }),
    makeVKey('→', { seq: 'RIGHT', cls: 'vkey-arrow', aria: '右箭头' }),
  );

  const row2 = el('div', 'key-row key-row-symbols');
  const pgUpBtn = makeVKey('PgUp', { cls: 'vkey-scroll', aria: '按住向上快速滚动' });
  pgUpBtn.dataset.scroll = 'up';
  pgUpBtn.title = '按住向上快速滚动（由慢渐快，松手即停）';
  const pgDnBtn = makeVKey('PgDn', { cls: 'vkey-scroll', aria: '按住向下快速滚动' });
  pgDnBtn.dataset.scroll = 'down';
  pgDnBtn.title = '按住向下快速滚动（由慢渐快，松手即停）';
  const detachBtn = makeVKey('^A d', { seq: 'TMUX_DETACH', aria: '分离 tmux (Ctrl+A d)' });
  detachBtn.title = '分离 tmux (Ctrl+A 然后 d)';
  row2.append(
    pgUpBtn,
    pgDnBtn,
    makeVKey('^D', { seq: 'CTRL_D' }),
    makeVKey('^L', { seq: 'CTRL_L' }),
    detachBtn,
    el('span', 'key-spacer'),
    makeVKey('Home', { seq: 'HOME' }),
    makeVKey('End', { seq: 'END' }),
    makeVKey('↵', { seq: 'ENTER' }),
  );
  keypad.append(quickForm, row1, row2);

  root.append(stage, keypad);
  container.append(root);

  let currentStatusText = '正在连接…';
  let copyFlashTimer = 0;

  function setHudState(state, text) {
    currentStatusText = text;
    clearTimeout(copyFlashTimer);
    statusEl.textContent = text;
    statusDot.dataset.state = state;
    hud.dataset.state = state;
  }

  function flashHudNotice(text, ms = 1800) {
    clearTimeout(copyFlashTimer);
    statusEl.textContent = text;
    hud.dataset.copied = '1';
    copyFlashTimer = setTimeout(() => {
      delete hud.dataset.copied;
      statusEl.textContent = currentStatusText;
    }, ms);
  }

  function flashCopied() {
    onCopied?.();
    flashHudNotice('已复制', 1200);
  }

  function syncLockUi() {
    lockBtn.setAttribute('aria-pressed', String(sizeLocked));
    lockBtn.innerHTML = sizeLocked ? HUD_SVGS.lock : HUD_SVGS.unlock;
    lockBtn.title = sizeLocked
      ? '已锁定终端尺寸（缩放当前小窗时不会把远端 tmux 挤小；点击解除锁定）'
      : '终端尺寸随当前窗口自动适应（点击可锁定远端终端尺寸）';
  }
  syncLockUi();

  const validSegment = v => typeof v === 'string' && v.trim() && v !== '.' && v !== '..' && !/[\\/\x00-\x1f\x7f]/.test(v);
  if (!validSegment(labId) || !validSegment(name) || !window.Terminal) {
    setHudState('disconnected', !window.Terminal ? '终端组件加载失败' : '终端参数无效');
    return {
      focus() {},
      setFontSize() {},
      setTerminalOptions() {},
      syncRemoteSize() {},
      syncSlotSize() {},
      setVisible() {},
      reconnect() {},
      dispose() { root.remove(); },
    };
  }

  const term = new window.Terminal({
    fontFamily: resolveFontFamily(settings.fontFamilyId),
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    cursorStyle: settings.cursorStyle,
    scrollback: settings.scrollback,
    scrollSensitivity: 1,
    fastScrollSensitivity: 5,
    fastScrollModifier: 'alt',
    smoothScrollDuration: 0,
    macOptionIsMeta: false,
    macOptionClickForcesSelection: true,
    cursorBlink: false,
    screenReaderMode: false,
    disableStdin: true,
    theme: {
      background: '#0d171c',
      foreground: '#e2eeea',
      cursor: '#eab354',
      selectionBackground: 'rgba(45, 212, 191, 0.32)',
    },
  });
  term.open(host);
  let canvasAddon = null;
  function applyCanvasRenderer(enabled) {
    const want = Boolean(enabled);
    if (want && !canvasAddon) {
      try {
        if (window.CanvasAddon?.CanvasAddon) {
          canvasAddon = new window.CanvasAddon.CanvasAddon();
          term.loadAddon(canvasAddon);
          return true;
        }
      } catch {
        canvasAddon = null;
      }
    } else if (!want && canvasAddon) {
      try { canvasAddon.dispose(); } catch {}
      canvasAddon = null;
      return true;
    }
    return false;
  }
  applyCanvasRenderer(settings.canvasRenderer);
  term.textarea.setAttribute('aria-label', `终端 ${name} 输入`);
  const viewport = host.querySelector('.xterm-viewport');
  const screenEl = host.querySelector('.xterm-screen');

  // Ensure `Shift + Drag` (and `Option/Alt + Drag`) forces local selection inside tmux mouse-tracking mode on ALL platforms (including macOS),
  // and starts a fresh selection outside mouse-tracking mode when no prior selection exists.
  const selSvc = term._core?._selectionService;
  if (selSvc) {
    if (typeof selSvc.shouldForceSelection === 'function') {
      selSvc.shouldForceSelection = ev => Boolean(ev.shiftKey || ev.altKey);
    }
    if (typeof selSvc._handleIncrementalClick === 'function' && typeof selSvc._handleSingleClick === 'function') {
      const origInc = selSvc._handleIncrementalClick.bind(selSvc);
      selSvc._handleIncrementalClick = ev => {
        if (!selSvc.hasSelection) selSvc._handleSingleClick(ev);
        else origInc(ev);
      };
    }
  }

  // Desktop copy-on-select on mouse release (`Shift + 滑动鼠标` or normal drag selection).
  // Disabled on touch/mobile so taps never accidentally copy — mobile uses native OS long-press selection.
  let pointerSelecting = false;
  host.addEventListener('mousedown', ev => {
    if (isMobileOrTouch) return;
    if (ev.button === 0) pointerSelecting = true;
  }, true);

  const onWindowMouseUp = () => {
    if (disposed || isMobileOrTouch || !pointerSelecting) return;
    pointerSelecting = false;
    if (!settings.copyOnSelect || !term.hasSelection()) return;
    const selected = term.getSelection();
    if (selected) {
      copyToClipboard(selected).then(ok => {
        if (ok) flashCopied();
      });
    }
  };
  window.addEventListener('mouseup', onWindowMouseUp);

  term.element?.addEventListener('copy', () => {
    if (term.hasSelection() || hasNativeTextSelection()) flashCopied();
  });

  // Support `tmux` native copy-mode OSC 52 clipboard sequences (`\x1b]52;c;<base64>\x07`)
  const oscDisposable = term.parser?.registerOscHandler?.(52, payload => {
    const semi = payload.indexOf(';');
    if (semi < 0) return false;
    const b64 = payload.slice(semi + 1).trim();
    if (!b64 || b64 === '?') return true;
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const text = new TextDecoder('utf-8').decode(bytes);
      if (text) copyToClipboard(text).then(ok => { if (ok) flashCopied(); });
    } catch {}
    return true;
  });

  term.textarea.addEventListener('focus', () => {
    term.options.cursorBlink = Boolean(settings.cursorBlink);
    syncActiveRemoteSize();
    onFocus?.();
  });
  term.textarea.addEventListener('blur', () => {
    term.options.cursorBlink = false;
  });

  // Wheel scrolling:
  // - Normal terminals (`!areMouseEventsActive`): 100% pure native xterm.js pixel scrolling (`return true`).
  // - `tmux` / mouse-tracking terminals (`areMouseEventsActive`):
  //   * Prevents hidden-mount `_charSizeService.hasValidSize === false` / `_wheelPartialScroll = NaN` dead-wheel bugs in xterm.js
  //   * Snaps viewport to `baseY` if ever offset
  //   * Calibrates high-frequency trackpad pixel deltas to `tmux`'s 5-line step while keeping physical mouse-wheel notches instant.
  // - NO mouse-wheel font zoom (`Ctrl/Cmd + Wheel` never changes font size).
  let tmuxWheelAccumPx = 0;
  let lastTmuxWheelAt = 0;

  term.attachCustomWheelEventHandler(ev => {
    const core = term._core;
    const mouseSvc = core?.coreMouseService;
    if (!mouseSvc?.areMouseEventsActive) {
      return true;
    }
    if (!ev.deltaY || ev.shiftKey) return false;

    const charSvc = core?._charSizeService;
    if (charSvc && !charSvc.hasValidSize) charSvc.measure();

    const buf = term.buffer?.active;
    if (buf && buf.viewportY < buf.baseY) {
      term.scrollToBottom();
    }

    const now = performance.now();
    const dt = now - lastTmuxWheelAt;
    if (dt > 160 || (tmuxWheelAccumPx * ev.deltaY < 0)) {
      tmuxWheelAccumPx = 0;
    }
    lastTmuxWheelAt = now;

    let dir = 0;
    if (ev.deltaMode === 1 || ev.deltaMode === 2 || (dt > 35 && Math.abs(ev.deltaY) >= 80)) {
      dir = ev.deltaY < 0 ? -1 : 1;
      tmuxWheelAccumPx = 0;
    } else {
      const STEP_PX = 44;
      tmuxWheelAccumPx += ev.deltaY;
      if (Math.abs(tmuxWheelAccumPx) < STEP_PX) return false;
      dir = tmuxWheelAccumPx < 0 ? -1 : 1;
      tmuxWheelAccumPx -= dir * STEP_PX;
      if (Math.abs(tmuxWheelAccumPx) > STEP_PX) {
        tmuxWheelAccumPx = dir * STEP_PX * 0.5;
      }
    }

    if (dir !== 0 && screenEl) {
      const coords = core?._mouseService?.getMouseReportCoords?.(ev, core.screenElement || screenEl);
      const rect = screenEl.getBoundingClientRect();
      const relX = Math.max(0, Math.min(Math.max(0, rect.width - 1), ev.clientX - rect.left));
      const relY = Math.max(0, Math.min(Math.max(0, rect.height - 1), ev.clientY - rect.top));
      const col = coords ? coords.col : Math.max(0, Math.min(term.cols - 1, Math.floor((relX / Math.max(1, rect.width)) * term.cols)));
      const row = coords ? coords.row : Math.max(0, Math.min(term.rows - 1, Math.floor((relY / Math.max(1, rect.height)) * term.rows)));
      mouseSvc.triggerMouseEvent({
        col,
        row,
        x: coords?.x ?? Math.round(relX),
        y: coords?.y ?? Math.round(relY),
        button: 4,
        action: dir < 0 ? 0 : 1,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
      });
    }
    return false;
  });

  // Mobile touch gestures inside the terminal window:
  // - 2-finger pinch proportionally zooms the locked PTY canvas (like zooming an image, crisp subpixel native font, zero PTY resize).
  // - Stationary long-press uses the OS native text selection & copy menu (never hijacked by custom click-to-copy).
  // - 1-finger vertical drag seamlessly scrolls host viewport and continues into tmux history without stopping at top/bottom.
  // - 1-finger horizontal drag pans natively across zoomed wide PTY canvas.
  let touchStartX = 0;
  let touchStartY = 0;
  let touchLastY = null;
  let touchAxis = null;
  let touchAccumPx = 0;
  let touchMoved = false;
  let longPressTimer = 0;
  let pressedLineText = '';
  let pinchStartDist = 0;
  let pinchStartFont = 0;
  let gestureStartFont = 0;
  let pinchBaseW = 0;
  let pinchBaseH = 0;
  let pinchStartMidX = 0;
  let pinchStartMidY = 0;
  let pinchLastMidX = 0;
  let pinchLastMidY = 0;
  let pinchStartScrollLeft = 0;
  let pinchStartScrollTop = 0;
  let pinchPendingFont = null;
  let pinching = false;
  let pinchDirty = false;

  function clearLongPressTimer() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = 0;
    }
  }

  function hasNativeTextSelection() {
    try {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || !sel.toString()) return false;
      return Boolean(selectOverlay.contains(sel.anchorNode) || host.contains(sel.anchorNode));
    } catch {
      return false;
    }
  }

  function extractTerminalSnapshot(targetBufRow) {
    const buf = term.buffer?.active;
    if (!buf) return { text: '', lineText: '', ratio: 1 };
    const total = buf.length || 0;
    const start = Math.max(0, total - 300);
    const logicalLines = [];
    let targetLogicalIdx = -1;
    for (let i = start; i < total; i += 1) {
      const line = buf.getLine(i);
      if (!line) continue;
      const piece = line.translateToString(true);
      if (line.isWrapped && logicalLines.length > 0) {
        logicalLines[logicalLines.length - 1] += piece;
      } else {
        logicalLines.push(piece);
      }
      if (i === targetBufRow) targetLogicalIdx = logicalLines.length - 1;
    }
    while (logicalLines.length > 0 && !logicalLines[logicalLines.length - 1]) {
      logicalLines.pop();
    }
    const lineText = targetLogicalIdx >= 0 && targetLogicalIdx < logicalLines.length
      ? logicalLines[targetLogicalIdx].trim()
      : '';
    const ratio = logicalLines.length > 1 && targetLogicalIdx >= 0
      ? Math.max(0, Math.min(1, targetLogicalIdx / (logicalLines.length - 1)))
      : 1;
    return { text: logicalLines.join('\n'), lineText, ratio };
  }

  function closeSelectOverlay() {
    if (selectOverlay.hidden) return;
    selectOverlay.hidden = true;
    try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
  }

  function openSelectOverlay(clientX, clientY) {
    const { bufRow } = touchCoordsToCell(clientX, clientY);
    const { text, lineText, ratio } = extractTerminalSnapshot(bufRow);
    if (!text) return;
    pressedLineText = lineText;
    selectCopyLineBtn.hidden = !lineText;
    selectBody.textContent = text;
    selectOverlay.hidden = false;
    try { navigator.vibrate?.(12); } catch {}
    requestAnimationFrame(() => {
      const maxScroll = Math.max(0, selectBody.scrollHeight - selectBody.clientHeight);
      selectBody.scrollTop = Math.round(maxScroll * ratio);
    });
  }

  selectCopyLineBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (pressedLineText) {
      copyToClipboard(pressedLineText).then(ok => { if (ok) flashCopied(); });
    }
    closeSelectOverlay();
  });

  selectDoneBtn.addEventListener('click', e => {
    e.stopPropagation();
    closeSelectOverlay();
  });

  selectBody.addEventListener('copy', () => {
    flashCopied();
  });

  host.addEventListener('contextmenu', ev => {
    if (isMobileOrTouch) ev.preventDefault();
  });

  function touchCoordsToCell(clientX, clientY) {
    if (!screenEl) return { col: 0, row: 0, bufRow: 0 };
    const rect = screenEl.getBoundingClientRect();
    const relX = Math.max(0, Math.min(Math.max(0, rect.width - 1), clientX - rect.left));
    const relY = Math.max(0, Math.min(Math.max(0, rect.height - 1), clientY - rect.top));
    const col = Math.max(0, Math.min(term.cols - 1, Math.floor((relX / Math.max(1, rect.width)) * term.cols)));
    const row = Math.max(0, Math.min(term.rows - 1, Math.floor((relY / Math.max(1, rect.height)) * term.rows)));
    const bufRow = (term.buffer?.active?.viewportY || 0) + row;
    return { col, row, bufRow, relX, relY };
  }

  function clearPinchTransform() {
    if (!term.element) return;
    term.element.style.transform = '';
    term.element.style.transformOrigin = '';
    term.element.style.willChange = '';
  }

  function beginPinchPreview(baseFont, midClientX = null, midClientY = null) {
    const rect = host.getBoundingClientRect();
    pinchBaseW = term.element?.offsetWidth || host.scrollWidth || 1;
    pinchBaseH = term.element?.offsetHeight || host.scrollHeight || 1;
    pinchStartScrollLeft = host.scrollLeft;
    pinchStartScrollTop = host.scrollTop;
    pinchStartMidX = midClientX !== null ? (midClientX - rect.left) : rect.width / 2;
    pinchStartMidY = midClientY !== null ? (midClientY - rect.top) : rect.height / 2;
    pinchLastMidX = pinchStartMidX;
    pinchLastMidY = pinchStartMidY;
    pinchPendingFont = baseFont;
  }

  function commitPinchPreview() {
    clearPinchTransform();
    const targetFont = pinchPendingFont;
    pinchPendingFont = null;
    if (targetFont === null || !isMobileOrTouch || !sizeLocked) return;
    const prevFont = mobileZoomFont ?? term.options.fontSize;
    if (targetFont === prevFont) return;
    const prevW = pinchBaseW || term.element?.offsetWidth || host.scrollWidth || 1;
    const prevH = pinchBaseH || term.element?.offsetHeight || host.scrollHeight || 1;
    const contentX = pinchStartScrollLeft + pinchStartMidX;
    const contentY = pinchStartScrollTop + pinchStartMidY;
    mobileZoomFont = targetFont;
    fit(false, false);
    const scaleX = (term.element?.offsetWidth || host.scrollWidth || prevW) / prevW;
    const scaleY = (term.element?.offsetHeight || host.scrollHeight || prevH) / prevH;
    host.scrollLeft = Math.max(0, contentX * scaleX - pinchLastMidX);
    host.scrollTop = Math.max(0, contentY * scaleY - pinchLastMidY);
  }

  function applyPinchScale(baseFont, scale, midClientX = null, midClientY = null) {
    if (!Number.isFinite(scale) || scale <= 0) return;
    if (isMobileOrTouch && sizeLocked) {
      const nextFont = Math.max(MIN_PINCH_FONT, Math.min(MAX_PINCH_FONT, Math.round(baseFont * scale * 4) / 4));
      pinchPendingFont = nextFont;
      const rect = host.getBoundingClientRect();
      pinchLastMidX = midClientX !== null ? (midClientX - rect.left) : rect.width / 2;
      pinchLastMidY = midClientY !== null ? (midClientY - rect.top) : rect.height / 2;
      if (term.element) {
        const visualScale = nextFont / Math.max(1, baseFont);
        const contentX = pinchStartScrollLeft + pinchStartMidX;
        const contentY = pinchStartScrollTop + pinchStartMidY;
        const tx = (pinchStartScrollLeft + pinchLastMidX) - contentX * visualScale;
        const ty = (pinchStartScrollTop + pinchLastMidY) - contentY * visualScale;
        term.element.style.transformOrigin = '0 0';
        term.element.style.willChange = 'transform';
        term.element.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${visualScale.toFixed(4)})`;
      }
      return;
    }
    const nextFont = Math.max(6, Math.min(MAX_TERM_FONT, Math.round(baseFont * scale)));
    if (nextFont !== term.options.fontSize) {
      term.options.fontSize = nextFont;
      term._core?._charSizeService?.measure?.();
      pinchDirty = true;
      fit(false, false);
    }
  }

  stage.addEventListener('gesturestart', ev => {
    if (!selectOverlay.hidden) return;
    if (ev.cancelable) ev.preventDefault();
    clearLongPressTimer();
    gestureStartFont = mobileZoomFont ?? term.options.fontSize ?? settings.fontSize;
    beginPinchPreview(gestureStartFont, ev.clientX ?? null, ev.clientY ?? null);
    pinching = true;
    pinchDirty = false;
  }, { passive: false });

  stage.addEventListener('gesturechange', ev => {
    if (!selectOverlay.hidden) return;
    if (ev.cancelable) ev.preventDefault();
    if (!pinchStartDist && gestureStartFont && typeof ev.scale === 'number') {
      applyPinchScale(gestureStartFont, ev.scale, ev.clientX ?? null, ev.clientY ?? null);
    }
  }, { passive: false });

  stage.addEventListener('gestureend', ev => {
    if (!selectOverlay.hidden) return;
    if (ev.cancelable) ev.preventDefault();
    gestureStartFont = 0;
    if (!pinchStartDist) {
      const shouldFlush = pinchDirty;
      pinching = false;
      pinchDirty = false;
      commitPinchPreview();
      if (shouldFlush && !sizeLocked) fit(false, true);
    }
  }, { passive: false });

  stage.addEventListener('touchstart', ev => {
    if (!selectOverlay.hidden && selectOverlay.contains(ev.target)) return;
    clearLongPressTimer();
    if (ev.touches.length === 2) {
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      const [t0, t1] = ev.touches;
      pinchStartDist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      pinchStartFont = mobileZoomFont ?? term.options.fontSize ?? settings.fontSize;
      beginPinchPreview(pinchStartFont, (t0.clientX + t1.clientX) / 2, (t0.clientY + t1.clientY) / 2);
      pinching = true;
      pinchDirty = false;
      touchLastY = null;
      touchAxis = null;
      touchAccumPx = 0;
      return;
    }
    if (ev.touches.length === 1 && !pinching && host.contains(ev.target)) {
      touchStartX = ev.touches[0].clientX;
      touchStartY = ev.touches[0].clientY;
      touchLastY = touchStartY;
      touchAxis = null;
      touchAccumPx = 0;
      touchMoved = false;
      syncActiveRemoteSize();
      if (isMobileOrTouch) {
        longPressTimer = setTimeout(() => {
          longPressTimer = 0;
          if (!disposed && !pinching && !touchMoved && touchLastY !== null && selectOverlay.hidden) {
            openSelectOverlay(touchStartX, touchStartY);
          }
        }, LONG_PRESS_COPY_MS);
      }
    } else {
      touchLastY = null;
      touchAxis = null;
    }
  }, { capture: true, passive: false });

  stage.addEventListener('touchmove', ev => {
    if (!selectOverlay.hidden && selectOverlay.contains(ev.target)) return;
    if (ev.touches.length === 2 && pinchStartDist > 0) {
      clearLongPressTimer();
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      const [t0, t1] = ev.touches;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      applyPinchScale(pinchStartFont, dist / pinchStartDist, (t0.clientX + t1.clientX) / 2, (t0.clientY + t1.clientY) / 2);
      return;
    }
    if (pinching || touchLastY === null || ev.touches.length !== 1) return;
    if (hasNativeTextSelection()) return;

    const curX = ev.touches[0].clientX;
    const curY = ev.touches[0].clientY;
    const absDx = Math.abs(curX - touchStartX);
    const absDy = Math.abs(curY - touchStartY);
    if (!touchMoved && (absDx > 8 || absDy > 8)) {
      touchMoved = true;
      clearLongPressTimer();
    }
    if (!touchAxis && (absDx >= 4 || absDy >= 4)) {
      touchAxis = absDx > absDy * 1.15 ? 'x' : 'y';
    }
    const core = term._core;
    const mouseSvc = core?.coreMouseService;
    if (touchAxis === 'x') {
      if (!mouseSvc?.areMouseEventsActive && host.scrollWidth > host.clientWidth + 1) {
        ev.stopPropagation();
      }
      return;
    }
    if (!mouseSvc?.areMouseEventsActive) return;
    if (!touchAxis && absDx > absDy) return;

    const dy = touchLastY - curY; // finger swipe UP => dy > 0 => scroll DOWN
    touchLastY = curY;
    if (!dy) return;

    // Take over vertical touch scrolling once moving vertically in tmux mouse mode so the browser's
    // native scroll lock never traps the gesture at host.scrollTop === 0; seamlessly pan host first
    // and carry remaining delta straight into tmux WheelUp/WheelDown within the same swipe.
    if (ev.cancelable) ev.preventDefault();
    const maxTop = Math.max(0, host.scrollHeight - host.clientHeight);
    let remDy = dy;
    if (maxTop > 1) {
      const prevTop = host.scrollTop;
      const nextTop = Math.max(0, Math.min(maxTop, prevTop + dy));
      const consumed = nextTop - prevTop;
      if (consumed !== 0) {
        host.scrollTop = nextTop;
        remDy = dy - consumed;
      }
    }
    if (Math.abs(remDy) < 0.5) {
      touchAccumPx = 0;
      return;
    }

    const buf = term.buffer?.active;
    if (buf && buf.viewportY < buf.baseY) {
      term.scrollToBottom();
    }
    touchAccumPx += remDy;
    const cellH = core?._renderService?.dimensions?.css?.cell?.height || 12;
    const touchStep = Math.max(44, Math.round(cellH * 4.5));
    if (Math.abs(touchAccumPx) >= touchStep && screenEl) {
      const { col, row, relX, relY } = touchCoordsToCell(touchStartX, touchStartY);
      let steps = 0;
      while (Math.abs(touchAccumPx) >= touchStep && steps < 3) {
        const dir = touchAccumPx < 0 ? -1 : 1;
        touchAccumPx -= dir * touchStep;
        steps += 1;
        mouseSvc.triggerMouseEvent({
          col, row, x: Math.round(relX), y: Math.round(relY),
          button: 4, action: dir < 0 ? 0 : 1, ctrl: false, alt: false, shift: false,
        });
      }
      if (steps >= 3 && Math.abs(touchAccumPx) >= touchStep) {
        touchAccumPx = Math.sign(touchAccumPx) * (touchStep - 1);
      }
    }
  }, { capture: true, passive: false });

  const resetTouchScroll = ev => {
    clearLongPressTimer();
    if (ev.touches.length < 2) {
      if (pinchStartDist > 0) {
        pinchStartDist = 0;
        commitPinchPreview();
      }
      if (ev.touches.length === 0) {
        const shouldFlushPinch = pinchDirty;
        pinching = false;
        pinchDirty = false;
        if (pinchPendingFont !== null) commitPinchPreview();
        if (shouldFlushPinch && !sizeLocked) fit(false, true);
      }
    }
    touchLastY = null;
    touchAxis = null;
    touchAccumPx = 0;
  };
  stage.addEventListener('touchend', resetTouchScroll, { capture: true, passive: true });
  stage.addEventListener('touchcancel', resetTouchScroll, { capture: true, passive: true });

  // 1:1 `@jupyterlab/terminal` keyboard & clipboard alignment (`pasteWithCtrlV: true`)
  term.attachCustomKeyEventHandler(event => {
    const key = event.key?.toLowerCase();
    if (IS_MAC && event.metaKey && !event.ctrlKey && !event.altKey) {
      if (key === 'v') return false;
      if (key === 'c' && term.hasSelection()) return false;
    }
    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      if (key === 'c' && (event.shiftKey || (!IS_MAC && term.hasSelection()))) {
        if (event.type === 'keydown') {
          const sel = term.getSelection();
          if (sel) {
            copyToClipboard(sel).then(ok => { if (ok) flashCopied(); });
            if (!event.shiftKey) term.clearSelection();
          }
          event.preventDefault();
        }
        return false;
      }
      if (key === 'v' && (event.shiftKey || !IS_MAC)) {
        return false;
      }
    }
    return true;
  });

  // ---- Sizing & Remote PTY Sync ----
  let socket = null;
  let socketIsHttp = false;
  let socketOpened = false;
  let lastSize = '';
  let remoteSizeTimer = 0;
  let needsVisibleFit = true;
  let ctrlArmed = false;
  let altArmed = false;
  let savedHostLeft = 0;
  let savedHostTop = 0;
  let hasSavedHostScroll = false;
  let savedLinesFromBottom = 0;

  host.addEventListener('scroll', () => {
    if (!disposed && layerVisible && host.clientHeight > 0) {
      savedHostLeft = host.scrollLeft;
      savedHostTop = host.scrollTop;
      hasSavedHostScroll = true;
    }
  }, { passive: true });

  term.onScroll(() => {
    if (!disposed && layerVisible && term.element?.clientHeight > 0) {
      const buf = term.buffer?.active;
      if (buf) savedLinesFromBottom = Math.max(0, buf.baseY - buf.viewportY);
    }
  });

  function sendInput(data) {
    if (!data || socket?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(['stdin', data]));
      return true;
    } catch {
      return false;
    }
  }

  function sendInputReliable(data) {
    if (!data || socket?.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    const raw = JSON.stringify(['stdin', data]);
    if (typeof socket.sendReliable === 'function') {
      return socket.sendReliable(raw);
    }
    try {
      socket.send(raw);
      return Promise.resolve(socket?.readyState === WebSocket.OPEN);
    } catch {
      return Promise.resolve(false);
    }
  }

  function pushRemoteSize(rows, cols, height, width, force = false) {
    if (!force && sizeLocked) return;
    if (socket?.readyState !== WebSocket.OPEN) return;
    const dimKey = `${rows}x${cols}`;
    if (force || dimKey !== lastSize) {
      socket.send(JSON.stringify(['set_size', rows, cols, height, width]));
      lastSize = dimKey;
      knownRemoteRows = rows;
      knownRemoteCols = cols;
    }
  }

  function ensureLiveRendererDimensions() {
    const charSvc = term._core?._charSizeService;
    if (charSvc) charSvc.measure();
    const renderSvc = term._core?._renderService;
    if (renderSvc?._isPaused && term.element?.offsetParent !== null) {
      renderSvc._isPaused = false;
      renderSvc._pausedResizeTask?.flush?.();
    }
    let cssCell = renderSvc?.dimensions?.css?.cell;
    if ((!cssCell?.width || !cssCell?.height) && renderSvc?._renderer?.value?._updateDimensions) {
      renderSvc._renderer.value._updateDimensions();
      cssCell = renderSvc?.dimensions?.css?.cell;
    }
    return { renderSvc, cssCell };
  }

  function clearMobileViewport() {
    mobileZoomFont = null;
    host.classList.remove('is-mobile-viewport');
    delete host.dataset.mobileFont;
    if (term.options.fontSize !== settings.fontSize) {
      term.options.fontSize = settings.fontSize;
      term._core?._charSizeService?.measure?.();
    }
    if (term.element) {
      term.element.style.width = '';
      term.element.style.height = '';
    }
  }

  function scrollHostToBottom() {
    if (!host) return;
    host.scrollTop = Math.max(0, host.scrollHeight - host.clientHeight);
    savedHostTop = host.scrollTop;
    savedHostLeft = host.scrollLeft;
    hasSavedHostScroll = true;
  }

  function applyRemoteSizeHint(info) {
    if (!info || typeof info !== 'object') return;
    const cols = Number(info.cols);
    const rows = Number(info.rows);
    let changed = false;
    if (Number.isInteger(cols) && cols >= 20 && cols <= 500 && cols !== knownRemoteCols) {
      knownRemoteCols = cols;
      changed = true;
    }
    if (Number.isInteger(rows) && rows >= 5 && rows <= 500 && rows !== knownRemoteRows) {
      knownRemoteRows = rows;
      changed = true;
    }
    if (changed && !disposed && isMobileOrTouch && sizeLocked) {
      fit(false, false);
    }
  }

  function inferAnsiViewportBounds(chunk) {
    if (!chunk) return false;
    let maxRow = 0;
    let maxCol = 0;
    const re = /\x1b\[(\d+);(\d+)([Hfr])/g;
    let m;
    while ((m = re.exec(chunk)) !== null) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (m[3] === 'r') {
        if (b > maxRow && b <= 300) maxRow = b;
      } else {
        if (a > maxRow && a <= 300) maxRow = a;
        if (b > maxCol && b <= 400) maxCol = b;
      }
    }
    let changed = false;
    if (maxRow > inferredRemoteRows) {
      inferredRemoteRows = maxRow;
      changed = true;
    }
    if (maxCol > inferredRemoteCols) {
      inferredRemoteCols = maxCol;
      changed = true;
    }
    return changed;
  }

  function fit(forceRemoteSync = false, immediateRemote = false) {
    if (disposed || !term.element) return;
    const useMobileLockedViewport = isMobileOrTouch && sizeLocked && !forceRemoteSync;
    if (useMobileLockedViewport) {
      const cols = knownRemoteCols
        ? Math.max(20, Math.min(500, knownRemoteCols))
        : Math.max(DEFAULT_LOCKED_MOBILE_COLS, inferredRemoteCols);
      const rows = knownRemoteRows
        ? Math.max(5, Math.min(500, knownRemoteRows))
        : Math.max(DEFAULT_LOCKED_MOBILE_ROWS, inferredRemoteRows);
      const availW = Math.max(0, host.clientWidth - 12);
      const availH = Math.max(0, host.clientHeight - 8);
      if (!availW || !availH || document.hidden) {
        if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
        needsVisibleFit = true;
        return;
      }
      const desiredFont = mobileZoomFont ?? Math.max(MIN_MOBILE_AUTO_FONT, Math.min(settings.fontSize, Math.floor(availW / (cols * 0.62))));
      if (term.options.fontSize !== desiredFont) {
        term.options.fontSize = desiredFont;
      }
      const { renderSvc, cssCell } = ensureLiveRendererDimensions();
      if (!cssCell?.width || !cssCell?.height) return;

      const hadOverflowBefore = host.scrollHeight > host.clientHeight + 2;
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
      const domRenderer = renderSvc?._renderer?.value;
      if (domRenderer?._rowElements && domRenderer._rowElements.length !== term.rows) {
        domRenderer.handleResize?.(term.cols, term.rows);
      }
      renderSvc?.refreshRows?.(0, term.rows - 1);

      const sbW = term._core?.viewport?.scrollBarWidth || 0;
      const naturalW = Math.ceil(cols * cssCell.width + sbW);
      const naturalH = Math.ceil(rows * cssCell.height);
      term.element.style.width = `${naturalW}px`;
      term.element.style.height = `${naturalH}px`;
      host.classList.add('is-mobile-viewport');
      host.dataset.mobileFont = String(desiredFont);
      term._core?.viewport?.syncScrollArea?.(true);
      if (!pinching && !hadOverflowBefore && !hasSavedHostScroll && host.scrollHeight > host.clientHeight + 2) {
        scrollHostToBottom();
      }
      if (socket?.readyState === WebSocket.OPEN) {
        needsVisibleFit = false;
      }
      return;
    }

    clearMobileViewport();
    const availH = term.element.clientHeight;
    const sbW = term._core?.viewport?.scrollBarWidth || 0;
    const availW = viewport?.clientWidth || Math.max(0, term.element.clientWidth - sbW);
    if (!availW || !availH || document.hidden) {
      needsVisibleFit = true;
      return;
    }
    const { renderSvc, cssCell } = ensureLiveRendererDimensions();
    if (!cssCell?.width || !cssCell?.height) return;
    const cols = Math.max(2, Math.floor(availW / cssCell.width));
    const rows = Math.max(1, Math.floor(availH / cssCell.height));
    const sizeChanged = cols !== term.cols || rows !== term.rows;
    if (Boolean(root.closest('[data-resizing]')) && !forceRemoteSync && !immediateRemote) {
      clearTimeout(remoteSizeTimer);
      return;
    }
    if (sizeChanged) term.resize(cols, rows);
    const domRenderer = renderSvc?._renderer?.value;
    if (domRenderer?._rowElements && domRenderer._rowElements.length !== term.rows) {
      domRenderer.handleResize?.(term.cols, term.rows);
      renderSvc.refreshRows?.(0, term.rows - 1);
    }
    term._core?.viewport?.syncScrollArea?.(true);

    const cameFromHidden = needsVisibleFit;
    if (socket?.readyState === WebSocket.OPEN) {
      needsVisibleFit = false;
    }

    if (!forceRemoteSync && (sizeLocked || pinching)) return;
    const dimsChanged = !lastSize || `${rows}x${cols}` !== lastSize;
    const shouldForce = Boolean(forceRemoteSync || (cameFromHidden && dimsChanged));
    clearTimeout(remoteSizeTimer);
    if (shouldForce || immediateRemote) {
      pushRemoteSize(rows, cols, availH, availW, shouldForce);
    } else {
      remoteSizeTimer = setTimeout(() => {
        if (!disposed && term.element) {
          const hNow = term.element.clientHeight || availH;
          const wNow = viewport?.clientWidth || Math.max(0, term.element.clientWidth - (term._core?.viewport?.scrollBarWidth || 0)) || availW;
          pushRemoteSize(term.rows, term.cols, hNow, wNow, false);
        }
      }, 300);
    }
  }

  function syncSlotSize(slotW, slotH) {
    if (disposed || sizeLocked || !term.element) return;
    if (term.element.clientWidth > 0 && term.element.clientHeight > 0) return;
    if (!Number.isFinite(slotW) || !Number.isFinite(slotH) || slotW < 40 || slotH < 30) return;
    const { cssCell } = ensureLiveRendererDimensions();
    if (!cssCell?.width || !cssCell?.height) return;
    const sbW = term._core?.viewport?.scrollBarWidth || 0;
    const availW = Math.max(16, Math.floor(slotW - 12 - sbW));
    const availH = Math.max(16, Math.floor(slotH - 8));
    const cols = Math.max(2, Math.floor(availW / cssCell.width));
    const rows = Math.max(1, Math.floor(availH / cssCell.height));
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    needsVisibleFit = true;
    pushRemoteSize(rows, cols, availH, availW, false);
  }

  document.fonts?.ready?.then?.(() => {
    if (!disposed && !initialScrollPending) fit(false, true);
  });

  let fitRaf = 0;
  const resizeObserver = new ResizeObserver(() => {
    if (fitRaf || disposed) return;
    fitRaf = requestAnimationFrame(() => {
      fitRaf = 0;
      fit(false, false);
    });
  });
  resizeObserver.observe(host);

  let lastActiveSyncAt = 0;
  function syncActiveRemoteSize() {
    if (disposed || sizeLocked || pinching) return;
    if (knownRemoteRows && knownRemoteCols && term.rows === knownRemoteRows && term.cols === knownRemoteCols) {
      return;
    }
    const now = performance.now();
    if (now - lastActiveSyncAt < 500) return;
    lastActiveSyncAt = now;
    fit(true, true);
  }

  root.addEventListener('pointerdown', () => {
    syncActiveRemoteSize();
    onFocus?.();
  });

  host.addEventListener('wheel', () => {
    syncActiveRemoteSize();
  }, { passive: true });

  lockBtn.addEventListener('click', e => {
    e.stopPropagation();
    sizeLocked = !sizeLocked;
    syncLockUi();
    if (!sizeLocked) fit(true, true);
    else fit(false, false);
    if (!isMobileOrTouch) term.focus();
  });

  function setTerminalOptions(nextOpts = {}) {
    if (nextOpts.fontSize !== undefined) mobileZoomFont = null;
    settings = normalizeTermSettings({ ...settings, ...nextOpts }, isMobileOrTouch);
    const nextFamily = resolveFontFamily(settings.fontFamilyId);
    let needsMeasure = false;
    if (term.options.fontFamily !== nextFamily) {
      term.options.fontFamily = nextFamily;
      needsMeasure = true;
    }
    if (term.options.fontSize !== settings.fontSize) {
      term.options.fontSize = settings.fontSize;
      needsMeasure = true;
    }
    if (term.options.lineHeight !== settings.lineHeight) {
      term.options.lineHeight = settings.lineHeight;
      needsMeasure = true;
    }
    if (term.options.cursorStyle !== settings.cursorStyle) {
      term.options.cursorStyle = settings.cursorStyle;
    }
    if (term.options.scrollback !== settings.scrollback) {
      term.options.scrollback = settings.scrollback;
    }
    if (document.activeElement === term.textarea) {
      term.options.cursorBlink = Boolean(settings.cursorBlink);
    }
    if (applyCanvasRenderer(settings.canvasRenderer)) {
      needsMeasure = true;
    }
    if (needsMeasure) {
      term._core?._charSizeService?.measure?.();
    }
    fit(false, true);
  }

  function setFontSize(nextSize) {
    setTerminalOptions({ fontSize: clampFontSize(nextSize, settings.fontSize) });
  }

  function syncRemoteSize(force = false) {
    if (disposed || sizeLocked) return;
    fit(Boolean(force), true);
  }

  // ---- Input & Mobile Virtual Keypad ----
  function syncModifierUi() {
    ctrlBtn.setAttribute('aria-pressed', String(ctrlArmed));
    altBtn.setAttribute('aria-pressed', String(altArmed));
    if (ctrlArmed && altArmed) quickInput.placeholder = 'CTRL+ALT 已激活：输入单键发送…';
    else if (altArmed) quickInput.placeholder = 'ALT 已激活：输入单键（如 m）发送…';
    else if (ctrlArmed) quickInput.placeholder = 'CTRL 已激活：输入单键（如 c）发送…';
    else quickInput.placeholder = '输入命令后发送…';
  }

  function setCtrlArmed(value) {
    ctrlArmed = Boolean(value);
    syncModifierUi();
  }

  function setAltArmed(value) {
    altArmed = Boolean(value);
    syncModifierUi();
  }

  function applyArmedModifiers(data) {
    if (!data || (!ctrlArmed && !altArmed)) return data;
    let out = data;
    if (ctrlArmed && out.length === 1) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
    }
    if (altArmed) {
      out = '\x1b' + out;
    }
    ctrlArmed = false;
    altArmed = false;
    syncModifierUi();
    return out;
  }

  function setKeypadVisible(visible) {
    keypad.hidden = !visible;
    toggleKeypadBtn.setAttribute('aria-pressed', String(visible));
    requestAnimationFrame(() => fit(false, false));
  }

  if (isMobileOrTouch) {
    setKeypadVisible(true);
  }

  toggleKeypadBtn.addEventListener('click', e => {
    e.stopPropagation();
    setKeypadVisible(keypad.hidden);
  });

  function getTmuxCopyModeOffset() {
    const core = term._core;
    const mouseSvc = core?.coreMouseService;
    if (!mouseSvc?.areMouseEventsActive) return -1;
    const buf = term.buffer?.active;
    if (!buf) return -1;
    const scanRows = Math.min(2, term.rows);
    for (let r = 0; r < scanRows; r += 1) {
      const line = buf.getLine(buf.viewportY + r)?.translateToString(true) || '';
      const m = line.match(/\[(\d+)\/(\d+)\]\s*$/);
      if (m) {
        const oy = Number(m[1]);
        const total = Number(m[2]);
        if (Number.isFinite(oy) && Number.isFinite(total) && oy <= total) {
          return oy;
        }
      }
    }
    return -1;
  }

  function jumpToBottom() {
    term.scrollToBottom();
    savedLinesFromBottom = 0;
    scrollHostToBottom();
    const core = term._core;
    const mouseSvc = core?.coreMouseService;
    if (mouseSvc?.areMouseEventsActive && socket?.readyState === WebSocket.OPEN) {
      const copyModeOffset = getTmuxCopyModeOffset();
      if (copyModeOffset >= 0) {
        const col = Math.max(0, Math.min(term.cols - 1, Math.floor(term.cols / 2)));
        const row = Math.max(0, Math.min(term.rows - 1, Math.floor((term.rows - 1) / 2)));
        const steps = Math.min(500, Math.ceil(copyModeOffset / 5) + 2);
        for (let i = 0; i < steps; i += 1) {
          mouseSvc.triggerMouseEvent({
            col, row, x: 0, y: 0,
            button: 4, action: 1, ctrl: false, alt: false, shift: false,
          });
        }
      }
    }
    if (!isMobileOrTouch) term.focus();
  }

  function ensureExitedTmuxCopyMode() {
    if (getTmuxCopyModeOffset() < 0) return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      let retryTimer = 0;
      let timeoutTimer = 0;
      let writeSub = null;
      const finish = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(retryTimer);
        clearTimeout(timeoutTimer);
        try { writeSub?.dispose?.(); } catch {}
        resolve(Boolean(ok));
      };
      const checkNow = () => {
        if (disposed || socket?.readyState !== WebSocket.OPEN) {
          finish(false);
          return;
        }
        if (getTmuxCopyModeOffset() < 0) {
          finish(true);
        }
      };
      writeSub = term.onWriteParsed?.(checkNow) || null;
      retryTimer = setTimeout(() => {
        if (!settled && !disposed && socket?.readyState === WebSocket.OPEN && getTmuxCopyModeOffset() >= 0) {
          jumpToBottom();
        }
      }, 500);
      timeoutTimer = setTimeout(() => {
        finish(!disposed && socket?.readyState === WebSocket.OPEN && getTmuxCopyModeOffset() < 0);
      }, 2000);
      jumpToBottom();
    });
  }

  scrollBottomBtn.addEventListener('click', e => {
    e.stopPropagation();
    jumpToBottom();
  });

  // Smooth press-and-hold scrolling for virtual keypad PgUp / PgDn:
  // ramps smoothly from gentle speed to steady cruising speed and stops immediately on release.
  let holdScrollRaf = 0;
  let holdScrollDir = 0;
  let holdScrollBtn = null;
  let holdScrollPointerId = null;
  let holdScrollStartAt = 0;
  let holdScrollLastAt = 0;
  let holdScrollCarry = 0;

  function stopHoldScroll() {
    if (holdScrollRaf) {
      cancelAnimationFrame(holdScrollRaf);
      holdScrollRaf = 0;
    }
    if (holdScrollBtn) {
      holdScrollBtn.classList.remove('is-scrolling');
      if (holdScrollPointerId !== null) {
        try {
          if (holdScrollBtn.hasPointerCapture?.(holdScrollPointerId)) {
            holdScrollBtn.releasePointerCapture(holdScrollPointerId);
          }
        } catch {}
      }
      holdScrollBtn = null;
    }
    holdScrollPointerId = null;
    holdScrollDir = 0;
    holdScrollCarry = 0;
  }

  function applySmoothScrollLines(dir, lineDelta) {
    if (!dir || lineDelta <= 0 || disposed) return 0;
    const core = term._core;
    const mouseSvc = core?.coreMouseService;
    const cellH = core?._renderService?.dimensions?.css?.cell?.height || 14;
    const maxHostTop = Math.max(0, host.scrollHeight - host.clientHeight);
    let rem = lineDelta;

    if (mouseSvc?.areMouseEventsActive) {
      if (dir < 0 && maxHostTop > 1 && host.scrollTop > 0) {
        const px = Math.min(host.scrollTop, rem * cellH);
        host.scrollTop = Math.max(0, host.scrollTop - px);
        rem -= px / cellH;
      } else if (dir > 0 && maxHostTop > 1 && host.scrollTop < maxHostTop && getTmuxCopyModeOffset() < 0) {
        const px = Math.min(maxHostTop - host.scrollTop, rem * cellH);
        host.scrollTop = Math.min(maxHostTop, host.scrollTop + px);
        rem -= px / cellH;
      }
      const buf = term.buffer?.active;
      if (buf && buf.viewportY < buf.baseY) term.scrollToBottom();
      const ticks = Math.min(3, Math.floor(rem / 5));
      if (ticks > 0 && socket?.readyState === WebSocket.OPEN) {
        const col = Math.max(0, Math.min(term.cols - 1, Math.floor(term.cols / 2)));
        const row = Math.max(0, Math.min(term.rows - 1, Math.floor((term.rows - 1) / 2)));
        for (let i = 0; i < ticks; i += 1) {
          mouseSvc.triggerMouseEvent({
            col, row, x: 0, y: 0,
            button: 4, action: dir < 0 ? 0 : 1, ctrl: false, alt: false, shift: false,
          });
        }
        rem -= ticks * 5;
      }
      return Math.min(rem, 4.99);
    }

    const buf = term.buffer?.active;
    if (dir < 0) {
      if (maxHostTop > 1 && host.scrollTop > 0) {
        const px = Math.min(host.scrollTop, rem * cellH);
        host.scrollTop = Math.max(0, host.scrollTop - px);
        rem -= px / cellH;
      }
      const whole = Math.floor(rem);
      if (whole > 0) {
        if (buf && buf.viewportY > 0) {
          term.scrollLines(-whole);
        }
        rem -= whole;
      }
      return rem;
    }

    if (buf && buf.viewportY < buf.baseY) {
      const whole = Math.floor(rem);
      if (whole > 0) {
        const avail = buf.baseY - buf.viewportY;
        const step = Math.min(whole, avail);
        if (step > 0) term.scrollLines(step);
        rem -= step;
      }
    }
    if (rem > 0 && (!buf || buf.viewportY >= buf.baseY) && maxHostTop > 1 && host.scrollTop < maxHostTop) {
      const px = Math.min(maxHostTop - host.scrollTop, rem * cellH);
      host.scrollTop = Math.min(maxHostTop, host.scrollTop + px);
      rem -= px / cellH;
    }
    return Math.min(rem, 0.999);
  }

  function stepHoldScroll(now) {
    if (!holdScrollDir || disposed || document.hidden || !layerVisible) {
      stopHoldScroll();
      return;
    }
    const dt = Math.min(0.05, Math.max(0, (now - holdScrollLastAt) / 1000));
    holdScrollLastAt = now;
    const elapsed = Math.max(0, (now - holdScrollStartAt) / 1000);
    const t = Math.min(1, elapsed / 0.85);
    const ease = t * t;
    const isTmuxMouse = Boolean(term._core?.coreMouseService?.areMouseEventsActive);
    const vMin = isTmuxMouse ? 10 : 7;
    const vMax = isTmuxMouse ? 50 : 85;
    const speed = vMin + (vMax - vMin) * ease;
    holdScrollCarry = applySmoothScrollLines(holdScrollDir, holdScrollCarry + speed * dt);
    holdScrollRaf = requestAnimationFrame(stepHoldScroll);
  }

  for (const [btn, dir] of [[pgUpBtn, -1], [pgDnBtn, 1]]) {
    btn.addEventListener('contextmenu', ev => ev.preventDefault());
    btn.addEventListener('pointerdown', ev => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      stopHoldScroll();
      holdScrollDir = dir;
      holdScrollBtn = btn;
      holdScrollPointerId = ev.pointerId;
      holdScrollStartAt = performance.now();
      holdScrollLastAt = holdScrollStartAt;
      btn.classList.add('is-scrolling');
      try { btn.setPointerCapture?.(ev.pointerId); } catch {}
      // Gentle initial nudge so even a quick tap feels responsive without harsh page jumping.
      const isTmuxMouse = Boolean(term._core?.coreMouseService?.areMouseEventsActive);
      holdScrollCarry = applySmoothScrollLines(dir, isTmuxMouse ? 5 : 1);
      holdScrollRaf = requestAnimationFrame(stepHoldScroll);
    });
    const onStop = ev => {
      if (holdScrollBtn !== btn) return;
      if (holdScrollPointerId !== null && ev.pointerId !== undefined && ev.pointerId !== holdScrollPointerId) return;
      stopHoldScroll();
    };
    btn.addEventListener('pointerup', onStop);
    btn.addEventListener('pointercancel', onStop);
    btn.addEventListener('lostpointercapture', onStop);
  }

  ctrlBtn.addEventListener('click', e => {
    e.stopPropagation();
    setCtrlArmed(!ctrlArmed);
    if (!isMobileOrTouch) term.focus();
  });

  altBtn.addEventListener('click', e => {
    e.stopPropagation();
    setAltArmed(!altArmed);
    if (!isMobileOrTouch) term.focus();
  });

  keypad.addEventListener('click', event => {
    const btn = event.target.closest('.vkey');
    if (!btn || btn === ctrlBtn || btn === altBtn || btn.dataset.scroll) return;
    if (btn.dataset.seq === 'TMUX_DETACH') {
      if (ctrlArmed || altArmed) {
        ctrlArmed = false;
        altArmed = false;
        syncModifierUi();
      }
      sendInput('\x01');
      setTimeout(() => {
        if (!disposed) sendInput('d');
      }, 40);
      if (!isMobileOrTouch) term.focus();
      return;
    }
    if (btn.dataset.seq && SEQUENCES[btn.dataset.seq]) {
      sendInput(applyArmedModifiers(SEQUENCES[btn.dataset.seq]));
      if (!isMobileOrTouch) term.focus();
      return;
    }
    if (btn.dataset.raw) {
      sendInput(applyArmedModifiers(btn.dataset.raw));
      if (!isMobileOrTouch) term.focus();
    }
  });

  let quickSending = false;
  quickForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (quickSending || disposed) return;
    if (socket?.readyState !== WebSocket.OPEN) {
      flashHudNotice('未连接，已保留输入');
      return;
    }
    syncActiveRemoteSize();
    const text = quickInput.value;
    const hadModCombo = Boolean((ctrlArmed || altArmed) && text.length === 1);
    quickSending = true;
    quickSend.disabled = true;
    try {
      term.scrollToBottom();
      savedLinesFromBottom = 0;
      scrollHostToBottom();
      const readyForInput = await ensureExitedTmuxCopyMode();
      if (!readyForInput) {
        flashHudNotice('未退出历史浏览，已保留输入');
        return;
      }
      const payload = hadModCombo ? applyArmedModifiers(text) : (text + '\r');
      const sent = await sendInputReliable(payload);
      if (!sent) {
        flashHudNotice('发送失败，已保留输入');
        return;
      }
      if (quickInput.value === text) {
        quickInput.value = '';
      }
    } finally {
      quickSending = false;
      quickSend.disabled = false;
    }
  });

  term.onData(data => {
    syncActiveRemoteSize();
    sendInput(applyArmedModifiers(data));
  });

  // ---- Coalesced Frame Writer & WebSocket / HTTP Fallback Lifecycle ----
  const endpoint = new URL(`/api/v1/labs/${encodeURIComponent(labId)}/terminals/${encodeURIComponent(name)}/ws`, location.origin);
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const httpEndpoint = `/api/v1/labs/${encodeURIComponent(labId)}/terminals/${encodeURIComponent(name)}/http`;
  const sizeEndpoint = `/api/v1/labs/${encodeURIComponent(labId)}/terminals/${encodeURIComponent(name)}/size`;

  let layerVisible = !container.hidden;
  const isWidgetActiveForHttp = () => !disposed && !document.hidden && layerVisible;

  function syncHttpPollingState() {
    if (socket && typeof socket.setPaused === 'function') {
      socket.setPaused(!isWidgetActiveForHttp());
    }
  }

  function createHttpTerminalSocket(baseUrl) {
    let sid = '';
    let closed = false;
    let paused = !isWidgetActiveForHttp();
    let resumeResolve = null;
    let pendingFrames = [];
    let pendingAcks = [];
    let sendFlushScheduled = false;
    let sending = false;

    function resolvePendingAcks(list, ok) {
      for (const resolve of list) {
        try { resolve(Boolean(ok)); } catch {}
      }
    }

    function handlePollPayload(entry) {
      if (closed || !entry) return;
      if (entry.missing) {
        failClose(1006);
        return;
      }
      if (Array.isArray(entry.frames)) {
        for (const f of entry.frames) {
          if (closed) return;
          if (typeof f === 'string') transport.onmessage?.({ data: f });
        }
      }
      if (entry.remote_size) applyRemoteSizeHint(entry.remote_size);
      if (entry.closed) {
        failClose(1000);
      }
    }

    const pollHandler = {
      onPayload: handlePollPayload,
      onError(code = 1006) {
        failClose(code);
      },
    };

    async function catchUpAndWake(activeSid) {
      try {
        const pr = await fetch(`${baseUrl}/${encodeURIComponent(activeSid)}?wait=0`, { cache: 'no-store' });
        if (closed || activeSid !== sid) return;
        if (!pr.ok) {
          failClose(pr.status === 403 ? 1008 : 1006);
          return;
        }
        const data = await pr.json().catch(() => null);
        if (closed || activeSid !== sid || !data) return;
        handlePollPayload(data);
      } catch {
        // Shared poller will pick up on next cycle or report connection error.
      }
    }

    async function flushSendQueue() {
      sendFlushScheduled = false;
      if (sending || closed || !sid || transport.readyState !== WebSocket.OPEN) {
        if (pendingAcks.length && (closed || !sid || transport.readyState !== WebSocket.OPEN)) {
          const dead = pendingAcks;
          pendingAcks = [];
          resolvePendingAcks(dead, false);
        }
        return;
      }
      sending = true;
      try {
        while (!closed && sid && pendingFrames.length) {
          const batch = pendingFrames;
          const acks = pendingAcks;
          pendingFrames = [];
          pendingAcks = [];
          const body = batch.length === 1 ? { frame: batch[0] } : { frames: batch };
          let res;
          try {
            res = await fetch(`${baseUrl}/${encodeURIComponent(sid)}`, {
              method: 'POST',
              cache: 'no-store',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            });
          } catch {
            resolvePendingAcks(acks, false);
            continue;
          }
          if (res.status === 404 || res.status === 410) {
            resolvePendingAcks(acks, false);
            failClose(1006);
            return;
          }
          resolvePendingAcks(acks, res.ok);
        }
      } finally {
        sending = false;
        if (!closed && sid && pendingFrames.length && !sendFlushScheduled) {
          sendFlushScheduled = true;
          queueMicrotask(() => { void flushSendQueue(); });
        } else if (pendingAcks.length && (closed || !sid || transport.readyState !== WebSocket.OPEN)) {
          const dead = pendingAcks;
          pendingAcks = [];
          resolvePendingAcks(dead, false);
        }
      }
    }

    const waitUntilResumed = () => {
      if (!paused || closed) return Promise.resolve();
      return new Promise(resolve => {
        const prev = resumeResolve;
        resumeResolve = () => {
          resumeResolve = null;
          prev?.();
          resolve();
        };
      });
    };

    const transport = {
      readyState: WebSocket.CONNECTING,
      onopen: null,
      onmessage: null,
      onclose: null,
      setPaused(nextPaused) {
        const flag = Boolean(nextPaused);
        if (flag === paused || closed) return;
        paused = flag;
        if (paused) {
          if (sid) sharedHttpPoller.unregister(sid);
        } else {
          resumeResolve?.();
          if (sid && transport.readyState === WebSocket.OPEN) {
            const needWake = sharedHttpPoller.isRunning() && !sharedHttpPoller.isInflight(sid);
            sharedHttpPoller.register(sid, pollHandler);
            if (needWake) void catchUpAndWake(sid);
          }
        }
      },
      send(raw) {
        if (closed || !sid || transport.readyState !== WebSocket.OPEN) return;
        let frame;
        try { frame = JSON.parse(raw); } catch { return; }
        if (!Array.isArray(frame) || frame[0] === 'ping') return;
        const last = pendingFrames[pendingFrames.length - 1];
        if (frame[0] === 'stdin' && last?.[0] === 'stdin' && last[1].length + frame[1].length <= 32768) {
          last[1] += frame[1];
        } else if (
          frame[0] === 'set_size'
          && last?.[0] === 'set_size'
          && (
            (last[1] === frame[1] && last[2] === frame[2])
            || pendingFrames[pendingFrames.length - 2]?.[0] === 'set_size'
          )
        ) {
          pendingFrames[pendingFrames.length - 1] = frame;
        } else {
          pendingFrames.push(frame);
        }
        if (!sending && !sendFlushScheduled) {
          sendFlushScheduled = true;
          queueMicrotask(() => { void flushSendQueue(); });
        }
      },
      sendReliable(raw) {
        if (closed || !sid || transport.readyState !== WebSocket.OPEN) return Promise.resolve(false);
        return new Promise(resolve => {
          pendingAcks.push(resolve);
          transport.send(raw);
          if (!pendingFrames.length && !sending) {
            const idx = pendingAcks.indexOf(resolve);
            if (idx >= 0) pendingAcks.splice(idx, 1);
            resolve(false);
          }
        });
      },
      close() {
        if (closed) return;
        closed = true;
        paused = false;
        transport.readyState = WebSocket.CLOSED;
        const dead = pendingAcks;
        pendingAcks = [];
        resolvePendingAcks(dead, false);
        resumeResolve?.();
        if (sid) {
          const closingSid = sid;
          sid = '';
          sharedHttpPoller.unregister(closingSid);
          try {
            fetch(`${baseUrl}/${encodeURIComponent(closingSid)}`, {
              method: 'DELETE',
              cache: 'no-store',
              keepalive: true,
            }).catch(() => {});
          } catch {}
        }
      },
    };

    function failClose(code = 1006) {
      if (closed) return;
      closed = true;
      paused = false;
      transport.readyState = WebSocket.CLOSED;
      const dead = pendingAcks;
      pendingAcks = [];
      resolvePendingAcks(dead, false);
      if (sid) {
        sharedHttpPoller.unregister(sid);
        sid = '';
      }
      resumeResolve?.();
      transport.onclose?.({ code });
    }

    (async () => {
      try {
        while (!closed && paused) {
          await waitUntilResumed();
        }
        if (closed) return;
        const res = await fetch(baseUrl, { method: 'POST', cache: 'no-store' });
        if (!res.ok || closed) {
          failClose(res.status === 403 ? 1008 : 1006);
          return;
        }
        const body = await res.json().catch(() => null);
        sid = typeof body?.sid === 'string' ? body.sid : '';
        if (!sid || closed) {
          failClose(1006);
          return;
        }
        if (body?.remote_size) applyRemoteSizeHint(body.remote_size);
        transport.readyState = WebSocket.OPEN;
        transport.onopen?.();
        if (!closed && !paused) {
          sharedHttpPoller.register(sid, pollHandler);
        }
      } catch {
        if (!closed) failClose(1006);
      }
    })();

    return transport;
  }

  let writeBuf = '';
  let writeTimer = 0;
  let writeIsRaf = false;
  let initialScrollPending = true;
  let syncHudTimer = 0;

  function setHudSyncing(active) {
    clearTimeout(syncHudTimer);
    syncHudTimer = 0;
    if (active) {
      hud.dataset.syncing = '1';
      syncHudTimer = setTimeout(() => {
        syncHudTimer = 0;
        delete hud.dataset.syncing;
      }, 1200);
    } else {
      delete hud.dataset.syncing;
    }
  }

  function cancelPendingWrite() {
    if (!writeTimer) return;
    if (writeIsRaf) cancelAnimationFrame(writeTimer);
    else clearTimeout(writeTimer);
    writeTimer = 0;
  }

  function flushWrite() {
    writeTimer = 0;
    if (!writeBuf || disposed) return;
    let out = writeBuf;
    writeBuf = '';
    if (initialScrollPending) {
      initialScrollPending = false;
      out = ensureInitialAlternateScreen(out);
      if (isMobileOrTouch && sizeLocked && (!knownRemoteRows || !knownRemoteCols)) {
        if (inferAnsiViewportBounds(out)) fit(false, false);
      }
      term.write(out, () => {
        setHudSyncing(false);
        term.scrollToBottom();
        savedLinesFromBottom = 0;
        if (isMobileOrTouch && sizeLocked) scrollHostToBottom();
        if (!disposed && !sizeLocked) {
          if (term.element?.clientWidth > 0 && term.element?.clientHeight > 0) {
            fit(false, true);
            syncActiveRemoteSize();
          } else {
            needsVisibleFit = true;
          }
        }
      });
    } else {
      if (isMobileOrTouch && sizeLocked && (!knownRemoteRows || !knownRemoteCols)) {
        if (inferAnsiViewportBounds(out)) fit(false, false);
      }
      term.write(out);
    }
  }

  function queueWrite(chunk) {
    if (!chunk || disposed) return;
    writeBuf += chunk;
    if (initialScrollPending || writeBuf.length >= 262144) {
      cancelPendingWrite();
      flushWrite();
      return;
    }
    if (!writeTimer) {
      if (document.hidden) {
        writeIsRaf = false;
        writeTimer = setTimeout(flushWrite, 16);
      } else {
        writeIsRaf = true;
        writeTimer = requestAnimationFrame(flushWrite);
      }
    }
  }

  const RETRY_DELAYS_MS = [450, 1200, 2500, 5000];
  const HEARTBEAT_MS = 25000;
  let pingTimer = 0;
  let reconnectTimer = 0;
  let reconnectAttempts = 0;
  let wsHandshakeFailures = 0;
  let httpHandshakeFailures = 0;
  let useHttpFallback = preferHttpTransport;
  let remoteExited = false;
  let machineOffline = false;
  let probingLiveness = false;
  let everOpened = false;

  async function defaultCheckLabAlive() {
    try {
      const res = await fetch(`/api/v1/labs/${encodeURIComponent(labId)}/terminals`, { cache: 'no-store' });
      if (!res.ok) {
        return { ok: false, message: res.status === 404 ? '实例已移除' : '机器已离线' };
      }
      const list = await res.json().catch(() => null);
      const items = Array.isArray(list) ? list : (Array.isArray(list?.items) ? list.items : null);
      if (items && !items.some(it => it?.name === name)) {
        return { ok: false, message: '终端已结束', terminalGone: true };
      }
      return { ok: true };
    } catch {
      return { ok: false, message: '机器已离线' };
    }
  }

  function stopHeartbeat() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = 0;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    pingTimer = setInterval(() => {
      if (socket?.readyState === WebSocket.OPEN) {
        try { socket.send('["ping"]'); } catch {}
      }
    }, HEARTBEAT_MS);
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = 0;
    }
  }

  function enterMachineOffline(title = '机器已断连', sub = defaultOfflineSub) {
    machineOffline = true;
    stopHeartbeat();
    clearReconnectTimer();
    const s = socket;
    socket = null;
    socketIsHttp = false;
    socketOpened = false;
    try { s?.close(); } catch {}
    cancelPendingWrite();
    writeBuf = '';
    term.reset();
    setHudSyncing(false);
    term.options.disableStdin = true;
    reconnectBtn.hidden = true;
    hud.hidden = true;
    offlineTitle.textContent = title;
    offlineSub.textContent = sub;
    offlineView.hidden = false;
    root.dataset.machineOffline = '1';
  }

  function markTerminalGone() {
    remoteExited = true;
    enterMachineOffline('终端已结束', '机器已恢复在线，但该远端终端已不存在');
  }

  function exitMachineOffline() {
    machineOffline = false;
    offlineView.hidden = true;
    hud.hidden = false;
    delete root.dataset.machineOffline;
  }

  function disconnected(msg, showRetry = false) {
    stopHeartbeat();
    clearReconnectTimer();
    flushWrite();
    setHudSyncing(false);
    socket = null;
    socketIsHttp = false;
    socketOpened = false;
    term.options.disableStdin = true;
    offlineView.hidden = true;
    hud.hidden = false;
    delete root.dataset.machineOffline;
    setHudState('disconnected', msg);
    reconnectBtn.hidden = !showRetry;
  }

  async function probeThenConnect() {
    if (disposed || socket || remoteExited || probingLiveness) return;
    probingLiveness = true;
    setHudState('connecting', '探测机器状态…');
    reconnectBtn.hidden = true;
    let verdict;
    try {
      verdict = await (checkReconnect ? checkReconnect() : defaultCheckLabAlive());
    } catch {
      verdict = { ok: false, message: '机器已下线' };
    } finally {
      probingLiveness = false;
    }
    if (disposed || socket || remoteExited) return;
    if (!verdict?.ok) {
      if (verdict?.terminalGone) {
        markTerminalGone();
      } else {
        enterMachineOffline();
      }
      return;
    }
    if (!useHttpFallback && !everOpened && wsHandshakeFailures >= 1) {
      useHttpFallback = true;
      reconnectAttempts = 0;
      exitMachineOffline();
      connect(false);
      return;
    }
    if (httpHandshakeFailures >= 2 || (!useHttpFallback && wsHandshakeFailures >= 2)) {
      disconnected('终端通道连接失败', true);
      return;
    }
    exitMachineOffline();
    connect(everOpened);
  }

  function scheduleAutoReconnect() {
    stopHeartbeat();
    clearReconnectTimer();
    flushWrite();
    setHudSyncing(false);
    socket = null;
    socketIsHttp = false;
    socketOpened = false;
    term.options.disableStdin = true;
    if (machineOffline) {
      enterMachineOffline();
      return;
    }
    setHudState('connecting', '自动重连中…');
    reconnectBtn.hidden = true;
    if (document.hidden || !layerVisible || disposed) return;
    if (reconnectAttempts >= RETRY_DELAYS_MS.length) {
      enterMachineOffline();
      return;
    }
    const delay = RETRY_DELAYS_MS[reconnectAttempts];
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0;
      void probeThenConnect();
    }, delay);
  }

  function connect(retrying = false) {
    if (socket || disposed || machineOffline || !layerVisible) return;
    if (preferHttpTransport) useHttpFallback = true;
    clearReconnectTimer();
    offlineView.hidden = true;
    hud.hidden = false;
    delete root.dataset.machineOffline;
    reconnectBtn.hidden = true;
    setHudState('connecting', retrying ? '自动重连中…' : (useHttpFallback ? 'HTTP 通道连接中…' : '正在连接…'));
    lastSize = '';
    needsVisibleFit = true;
    const activeHttp = useHttpFallback;
    let connection;
    try {
      connection = activeHttp ? createHttpTerminalSocket(httpEndpoint) : new WebSocket(endpoint.href);
    } catch {
      if (remoteExited) disconnected('无法连接', false);
      else if (!activeHttp && !everOpened) {
        useHttpFallback = true;
        activateGlobalHttpFallback();
        connect(false);
      } else {
        scheduleAutoReconnect();
      }
      return;
    }
    socket = connection;
    socketIsHttp = activeHttp;
    socketOpened = false;
    let opened = false;
    connection.onopen = () => {
      if (connection !== socket || disposed) return;
      opened = true;
      socketOpened = true;
      everOpened = true;
      remoteExited = false;
      exitMachineOffline();
      reconnectAttempts = 0;
      wsHandshakeFailures = 0;
      httpHandshakeFailures = 0;
      if (activeHttp) preferHttpTransport = true;
      reconnectBtn.hidden = true;
      if (retrying) {
        cancelPendingWrite();
        writeBuf = '';
        initialScrollPending = true;
        term.reset();
      }
      term.options.disableStdin = false;
      setHudState('connected', activeHttp ? '已连接 (HTTP)' : '已连接');
      if (initialScrollPending) setHudSyncing(true);
      if (!activeHttp) startHeartbeat();
      if (!activeHttp && isMobileOrTouch && sizeLocked) {
        fetch(sizeEndpoint, { cache: 'no-store' })
          .then(r => (r.ok ? r.json() : null))
          .then(info => { if (info) applyRemoteSizeHint(info); })
          .catch(() => {});
      }
      fit(!sizeLocked, true);
    };
    connection.onmessage = event => {
      if (connection !== socket || disposed) return;
      if (event.data === '["pong"]') return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (!Array.isArray(frame)) return;
      if (frame[0] === 'pong') return;
      if (frame[0] === 'remote_size') {
        flushWrite();
        applyRemoteSizeHint({ rows: frame[1], cols: frame[2] });
        return;
      }
      if (frame[0] === 'stdout' && typeof frame[1] === 'string') queueWrite(frame[1]);
      if (frame[0] === 'disconnect') {
        remoteExited = true;
        disconnected('终端已断开', true);
        connection.close();
      }
    };
    connection.onclose = ev => {
      if (connection !== socket || disposed) return;
      stopHeartbeat();
      if (!opened) {
        if (activeHttp) httpHandshakeFailures += 1;
        else wsHandshakeFailures += 1;
      }
      if (machineOffline) {
        enterMachineOffline();
        return;
      }
      if (remoteExited || ev?.code === 1008) {
        disconnected(remoteExited ? '终端已断开' : '连接已断开', remoteExited);
        return;
      }
      // First WebSocket handshake failed -> immediately switch ALL visible widgets to HTTP in parallel
      // without waiting 450ms or spamming redundant /terminals probes.
      if (!opened && !activeHttp && !everOpened) {
        socket = null;
        socketIsHttp = false;
        socketOpened = false;
        useHttpFallback = true;
        reconnectAttempts = 0;
        activateGlobalHttpFallback();
        connect(false);
        return;
      }
      scheduleAutoReconnect();
    };
  }

  const onGlobalHttpSwitch = () => {
    if (disposed || useHttpFallback) return;
    useHttpFallback = true;
    if (socket && !socketIsHttp && !socketOpened) {
      const stale = socket;
      socket = null;
      socketIsHttp = false;
      socketOpened = false;
      try { stale.close(); } catch {}
      reconnectAttempts = 0;
      clearReconnectTimer();
      if (layerVisible && !machineOffline && !remoteExited) {
        connect(everOpened);
      }
    } else if (!socket && reconnectTimer) {
      reconnectAttempts = 0;
      clearReconnectTimer();
      if (layerVisible && !machineOffline && !remoteExited) {
        connect(everOpened);
      }
    }
  };
  httpSwitchListeners.add(onGlobalHttpSwitch);

  const onVisibilityChange = () => {
    if (disposed) return;
    if (document.hidden) stopHoldScroll();
    syncHttpPollingState();
    if (document.hidden || !layerVisible) return;
    if (socket && !sizeLocked) {
      fit(false, false);
      syncActiveRemoteSize();
      return;
    }
    if (socket || remoteExited || machineOffline || probingLiveness) return;
    reconnectAttempts = 0;
    clearReconnectTimer();
    void probeThenConnect();
  };
  const onNetworkOnline = () => {
    if (disposed || document.hidden || !layerVisible || socket || remoteExited || probingLiveness) return;
    exitMachineOffline();
    reconnectAttempts = 0;
    clearReconnectTimer();
    void probeThenConnect();
  };
  const onPageHide = () => {
    if (useHttpFallback && socket) {
      try { socket.close(); } catch {}
      socket = null;
      socketIsHttp = false;
      socketOpened = false;
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('blur', stopHoldScroll);
  window.addEventListener('online', onNetworkOnline);
  window.addEventListener('pagehide', onPageHide);

  reconnectBtn.addEventListener('click', e => {
    e.stopPropagation();
    remoteExited = false;
    exitMachineOffline();
    reconnectAttempts = 0;
    wsHandshakeFailures = 0;
    httpHandshakeFailures = 0;
    clearReconnectTimer();
    try { socket?.close(); } catch {}
    socket = null;
    if (!isMobileOrTouch) term.focus();
    void probeThenConnect();
  });

  if (initialOffline) {
    enterMachineOffline();
  } else if (layerVisible) {
    connect();
  }

  return {
    root,
    term,
    focus() {
      try { term.focus(); } catch {}
    },
    setFontSize,
    setTerminalOptions,
    syncRemoteSize,
    syncSlotSize,
    setVisible(visible) {
      const next = Boolean(visible);
      if (next === layerVisible) return;
      layerVisible = next;
      syncHttpPollingState();
      if (next && !disposed) {
        if (!socket && !remoteExited && !machineOffline && !probingLiveness) {
          connect(everOpened);
        }
        requestAnimationFrame(() => {
          if (disposed) return;
          fit(false, false);
          syncActiveRemoteSize();
          if (hasSavedHostScroll) {
            host.scrollLeft = savedHostLeft;
            host.scrollTop = savedHostTop;
          }
          const buf = term.buffer?.active;
          if (buf && buf.type === 'normal') {
            if (savedLinesFromBottom <= 0) {
              term.scrollToBottom();
            } else {
              const targetY = Math.max(0, buf.baseY - savedLinesFromBottom);
              if (targetY !== buf.viewportY) term.scrollLines(targetY - buf.viewportY);
            }
          }
        });
      }
    },
    markTerminalGone,
    setMachineOffline(isOffline) {
      if (disposed) return;
      if (isOffline) {
        enterMachineOffline();
      } else if (machineOffline && !remoteExited) {
        exitMachineOffline();
        reconnectAttempts = 0;
        clearReconnectTimer();
        if (layerVisible) connect(everOpened);
      }
    },
    resumeIfOffline() {
      if (disposed || socket || remoteExited || !machineOffline || probingLiveness) return;
      exitMachineOffline();
      reconnectAttempts = 0;
      clearReconnectTimer();
      if (layerVisible) connect(everOpened);
    },
    reconnect() {
      remoteExited = false;
      machineOffline = false;
      reconnectAttempts = 0;
      wsHandshakeFailures = 0;
      httpHandshakeFailures = 0;
      clearReconnectTimer();
      try { socket?.close(); } catch {}
      socket = null;
      socketIsHttp = false;
      socketOpened = false;
      if (layerVisible) void probeThenConnect();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      httpSwitchListeners.delete(onGlobalHttpSwitch);
      stopHeartbeat();
      clearReconnectTimer();
      clearLongPressTimer();
      stopHoldScroll();
      clearTimeout(copyFlashTimer);
      clearTimeout(syncHudTimer);
      clearTimeout(remoteSizeTimer);
      cancelAnimationFrame(fitRaf);
      cancelPendingWrite();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', stopHoldScroll);
      window.removeEventListener('online', onNetworkOnline);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('mouseup', onWindowMouseUp);
      oscDisposable?.dispose?.();
      resizeObserver.disconnect();
      try { socket?.close(); } catch {}
      socket = null;
      term.dispose();
      root.remove();
    },
  };
}

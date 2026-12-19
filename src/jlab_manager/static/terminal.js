import { createTerminalWidget, normalizeTermSettings } from './term-widget.js?v=34';

if (window.parent !== window) {
  document.body.classList.add('is-embedded');
}

const UI_KEY = 'jlx:ui:v1';
const params = new URLSearchParams(location.search);
const lab = params.get('lab') || '';
const name = params.get('name') || '';

document.getElementById('name').textContent = name;
if (name) document.title = `终端 ${name} · JLX`;

function readSavedSettings() {
  const isMobile = matchMedia('(max-width: 640px)').matches;
  try {
    const ui = JSON.parse(localStorage.getItem(UI_KEY) || '{}') || {};
    return normalizeTermSettings({
      ...(ui.termSettings || {}),
      ...(ui.termFontSize && !ui.termSettings?.fontSize ? { fontSize: ui.termFontSize } : {}),
    }, isMobile);
  } catch {
    return normalizeTermSettings({}, isMobile);
  }
}

const mount = document.getElementById('standalone-mount');
const widget = createTerminalWidget(mount, {
  labId: lab,
  name,
  termSettings: readSavedSettings(),
});

window.addEventListener('storage', event => {
  if (event.key === UI_KEY) {
    widget.setTerminalOptions(readSavedSettings());
  }
});

window.addEventListener('message', event => {
  if (event.origin !== location.origin) return;
  if (event.data?.type === 'jlx:sync-size') widget.syncRemoteSize();
  if (event.data?.type === 'jlx:term-options') widget.setTerminalOptions(event.data.options);
});

window.addEventListener('pagehide', event => {
  if (!event.persisted) widget.dispose();
});

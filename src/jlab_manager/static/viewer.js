(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const lab = params.get('lab');
  const path = params.get('path');

  const pathEl = document.getElementById('v-path');
  const statusEl = document.getElementById('v-status');
  const dirtyEl = document.getElementById('v-dirty');
  const reloadBtn = document.getElementById('v-reload');
  const copyBtn = document.getElementById('v-copy');
  const saveBtn = document.getElementById('v-save');
  const nativeLink = document.getElementById('v-native');
  const main = document.getElementById('v-main');

  const validPart = s => typeof s === 'string' && s && s !== '.' && s !== '..' && !/[\\/%?#:\x00-\x1f\x7f]/.test(s);
  const validPath = s => typeof s === 'string' && s.length <= 4096 && s.split('/').every(validPart);

  window.addEventListener('storage', e => {
    if (e.key === 'jlx:ui:v1') {
      try {
        const ui = JSON.parse(e.newValue || '{}');
        if (ui.theme) document.documentElement.dataset.theme = ui.theme;
      } catch {}
    }
  });

  if (!validPart(lab) || !validPath(path)) {
    pathEl.textContent = '无效文件路径';
    main.innerHTML = '';
    const p = document.createElement('div');
    p.className = 'v-notice error';
    p.textContent = '文件路径无效，请从工作台文件列表重新打开。';
    main.append(p);
    return;
  }

  pathEl.textContent = path;
  pathEl.title = path;
  document.title = `${path.split('/').pop()} · JLX`;

  nativeLink.href = `/api/v1/labs/${encodeURIComponent(lab)}/native?${new URLSearchParams({ path })}`;
  nativeLink.hidden = false;

  let currentEditor = null;
  let dirty = false;
  let saving = false;

  function setDirty(next) {
    dirty = Boolean(next);
    dirtyEl.hidden = !dirty;
    saveBtn.disabled = !dirty || saving;
  }

  function stripAnsi(str) {
    return String(str).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  }

  function joinText(val) {
    return Array.isArray(val) ? val.join('') : typeof val === 'string' ? val : '';
  }

  function showNotice(text, isError = false) {
    main.replaceChildren();
    const box = document.createElement('div');
    box.className = `v-notice${isError ? ' error' : ''}`;
    const msg = document.createElement('p');
    msg.textContent = text;
    box.append(msg);
    main.append(box);
  }

  function renderTextEditor(model) {
    main.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'v-editor-wrap';
    const gutter = document.createElement('div');
    gutter.className = 'v-gutter';
    gutter.setAttribute('aria-hidden', 'true');
    const textarea = document.createElement('textarea');
    textarea.className = 'v-textarea';
    textarea.wrap = 'off';
    textarea.spellcheck = false;
    textarea.readOnly = !model.writable;
    textarea.value = model.content || '';
    textarea.setAttribute('aria-label', `${model.name} 文件内容`);

    let prevLineCount = 0;
    const syncLines = () => {
      const count = Math.max(1, textarea.value.split('\n').length);
      if (count !== prevLineCount) {
        prevLineCount = count;
        gutter.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
      }
    };
    syncLines();

    textarea.addEventListener('input', () => {
      syncLines();
      setDirty(true);
    });
    textarea.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrent();
      } else if (e.key === 'Tab' && !textarea.readOnly) {
        e.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText('    ', start, end, 'end');
        syncLines();
        setDirty(true);
      }
    });

    wrap.append(gutter, textarea);
    main.append(wrap);
    currentEditor = textarea;
    copyBtn.hidden = false;
    saveBtn.hidden = !model.writable;
    setDirty(false);
    statusEl.textContent = model.writable ? '' : '只读';
  }

  function renderNotebook(model) {
    main.replaceChildren();
    currentEditor = null;
    copyBtn.hidden = true;
    saveBtn.hidden = true;
    setDirty(false);

    const nb = model.content || {};
    const cells = Array.isArray(nb.cells) ? nb.cells : [];
    statusEl.textContent = `Notebook · ${cells.length} 个单元格`;

    const container = document.createElement('div');
    container.className = 'v-notebook';
    if (!cells.length) {
      const empty = document.createElement('div');
      empty.className = 'v-notice';
      empty.textContent = '空 Notebook（点击右上角「原生 Lab ↗」可连接内核运行代码）';
      container.append(empty);
    }

    for (const cell of cells) {
      if (!cell || typeof cell !== 'object') continue;
      const box = document.createElement('section');
      box.className = 'nb-cell';
      const source = joinText(cell.source);

      if (cell.cell_type === 'markdown') {
        const md = document.createElement('div');
        md.className = 'nb-md';
        md.textContent = source;
        box.append(md);
      } else {
        const head = document.createElement('div');
        head.className = 'nb-code-head';
        const count = cell.execution_count != null ? cell.execution_count : ' ';
        const badge = document.createElement('span');
        badge.textContent = `In [${count}]`;
        head.append(badge);
        const pre = document.createElement('pre');
        pre.className = 'nb-code';
        pre.textContent = source;
        box.append(head, pre);

        const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
        if (outputs.length) {
          const outWrap = document.createElement('div');
          outWrap.className = 'nb-outputs';
          for (const out of outputs) {
            if (!out || typeof out !== 'object') continue;
            if (out.output_type === 'stream') {
              const p = document.createElement('pre');
              p.className = `nb-out-text${out.name === 'stderr' ? ' nb-out-err' : ''}`;
              p.textContent = stripAnsi(joinText(out.text));
              outWrap.append(p);
            } else if (out.output_type === 'error') {
              const p = document.createElement('pre');
              p.className = 'nb-out-text nb-out-err';
              const tb = Array.isArray(out.traceback) ? out.traceback.join('\n') : `${out.ename || 'Error'}: ${out.evalue || ''}`;
              p.textContent = stripAnsi(tb);
              outWrap.append(p);
            } else if (out.data && typeof out.data === 'object') {
              if (typeof out.data['image/png'] === 'string') {
                const img = document.createElement('img');
                img.className = 'nb-out-img';
                img.alt = 'Notebook 输出图像';
                img.src = 'data:image/png;base64,' + joinText(out.data['image/png']).trim();
                outWrap.append(img);
              } else if (typeof out.data['image/jpeg'] === 'string') {
                const img = document.createElement('img');
                img.className = 'nb-out-img';
                img.alt = 'Notebook 输出图像';
                img.src = 'data:image/jpeg;base64,' + joinText(out.data['image/jpeg']).trim();
                outWrap.append(img);
              } else if (out.data['text/plain'] != null) {
                const p = document.createElement('pre');
                p.className = 'nb-out-text';
                p.textContent = stripAnsi(joinText(out.data['text/plain']));
                outWrap.append(p);
              }
            }
          }
          if (outWrap.childElementCount) box.append(outWrap);
        }
      }
      container.append(box);
    }
    main.append(container);
  }

  async function load() {
    if (dirty && !confirm('当前有未保存修改，确定重新读取并丢弃本地修改？')) return;
    statusEl.textContent = '读取中…';
    reloadBtn.disabled = true;
    try {
      const url = `/api/v1/labs/${encodeURIComponent(lab)}/content?${new URLSearchParams({ path })}`;
      const res = await fetch(url, { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof body.detail === 'string' ? body.detail : `读取失败 (HTTP ${res.status})`);
      if (body.binary) {
        copyBtn.hidden = true;
        saveBtn.hidden = true;
        statusEl.textContent = '二进制文件';
        showNotice('此文件不是 UTF-8 文本格式，请点击右上角「原生 Lab ↗」查看或下载。');
      } else if (body.type === 'notebook') {
        renderNotebook(body);
      } else {
        renderTextEditor(body);
      }
    } catch (err) {
      statusEl.textContent = '加载失败';
      showNotice(err.message || '读取文件失败', true);
    } finally {
      reloadBtn.disabled = false;
    }
  }

  async function saveCurrent() {
    if (!currentEditor || !dirty || saving) return;
    saving = true;
    saveBtn.disabled = true;
    statusEl.textContent = '保存中…';
    try {
      const content = currentEditor.value;
      const res = await fetch(`/api/v1/labs/${encodeURIComponent(lab)}/content`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof body.detail === 'string' ? body.detail : `保存失败 (HTTP ${res.status})`);
      setDirty(currentEditor.value !== content);
      statusEl.textContent = '已保存';
    } catch (err) {
      statusEl.textContent = err.message || '保存失败';
    } finally {
      saving = false;
      saveBtn.disabled = !dirty;
    }
  }

  reloadBtn.addEventListener('click', load);
  saveBtn.addEventListener('click', saveCurrent);
  copyBtn.addEventListener('click', async () => {
    if (!currentEditor) return;
    try {
      await navigator.clipboard.writeText(currentEditor.value);
      statusEl.textContent = '已复制';
    } catch {}
  });
  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrent();
    }
  });

  load();
})();

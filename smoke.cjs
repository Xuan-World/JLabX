// Run with PLAYWRIGHT_CORE=/path/to/playwright-core CHROMIUM_PATH=/path/to/chrome node smoke.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const staticDir = path.join(__dirname, 'src/jlab_manager/static');
const origin = 'https://desk.invalid';
const remote = 'https://lab.invalid';
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

function makeLab(id, machine, displayName, host = 'atlas.invalid', gpus = 8) {
  const base = `${remote}/${id}/`;
  return {
    id,
    machine_id: machine,
    display_name: displayName,
    base_url: base,
    jupyter_url: base + 'lab',
    open_url: `/api/v1/labs/${id}/open`,
    native_url: `/api/v1/labs/${id}/native`,
    status: 'online',
    proxy_url: `/jupyter/${id}/`,
    embed_url: `/jupyter/${id}/lab`,
    capabilities: { contents: true, terminals: true },
    jupyter_version: '2.21.0',
    observed: {
      state: 'complete',
      checked_at: '2026-12-09T00:00:00Z',
      hostname: host,
      ip: machine === 'cpu' ? '192.0.2.20' : machine === 'eval' ? '192.0.2.30' : '192.0.2.10',
      node_count: gpus > 0 ? 2 : 1,
      gpu_count: gpus,
    },
  };
}

const file = (name, folder = '', type = 'file') => ({ name, type, path: folder ? `${folder}/${name}` : name });

function frame(title) {
  return {
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><meta charset=utf-8>
      <style>body{margin:24px;color:#304b45;font:15px system-ui}small{color:#657773}h2{font-weight:500}</style>
      <small>Local JupyterLab fixture</small><h2>${title}</h2>`,
  };
}

async function installFixtures(context) {
  const training = makeLab('training', 'atlas', 'Training Lab', 'atlas.invalid', 8);
  const review = makeLab('review', 'atlas', 'Review Lab', 'atlas.invalid', 8);
  const build = makeLab('build', 'cpu', 'Build Lab', 'cpu.invalid', 0);
  const machines = [
    { id: 'atlas', display_name: 'Atlas GPU', host: 'atlas.invalid', machine_count: 2, gpu_count: 8, note: 'Training nodes', status: 'online', labs: [training, review] },
    { id: 'cpu', display_name: 'Build CPU', host: 'cpu.invalid', machine_count: 1, gpu_count: 0, note: 'Build worker', status: 'online', labs: [build] },
  ];
  const labs = new Map(machines.flatMap(m => m.labs.map(l => [l.id, l])));
  let preferences = { machine_id: 'atlas', lab_id: training.id };
  let presets = [];
  let term_aliases = {};
  let workspace = null;

  const terms = {
    training: ['1', '3', '5'],
    review: ['analysis'],
    build: ['builder'],
    eval: ['eval-loop', 'monitor'],
  };
  let trainingZombies = ['zombie-01', 'zombie-02'];
  const files = {
    training: { '': [file('experiments', '', 'directory'), file('train.py')], experiments: [file('baseline.py', 'experiments')] },
    review: { '': [file('metrics.csv')] },
    build: { '': [file('Makefile')] },
    eval: { '': [file('eval.py')] },
  };
  const fileContents = {
    'train.py': 'import torch\nprint("training loop ready")\n',
    'experiments/baseline.py': '# baseline\n',
    'experiments/untitled7.py': '# new python file\n',
    'eval.py': 'print("eval metrics")\n',
  };

  const terminalPosts = [], terminalDeletes = [], labDeletes = [], filePosts = [], fileUploads = [], registerPosts = [];
  const terminalInputs = [], terminalSizes = [], nativeLoads = [], presetSaves = [], machineOrders = [], terminalOrders = [], unexpected = [];
  const control = {};
  const activeSockets = new Map();
  const socketConnectCounts = new Map();
  const httpSessions = new Map();
  let httpSeq = 0;
  const createdName = 'smoke-02';
  const createdFile = file('untitled7.py', 'experiments');

  await context.addInitScript(() => {
    if (!URL.parse) URL.parse = (url, base) => { try { return new URL(url, base); } catch { return null; } };
  });

  await context.routeWebSocket('**/*', socket => {
    if (control.blockWebSocket) {
      return socket.close({ code: 1006, reason: 'proxy stripped websocket upgrade' });
    }
    const url = new URL(socket.url());
    const match = /^\/api\/v1\/labs\/([^/]+)\/terminals\/([^/]+)\/ws$/.exec(url.pathname);
    if (url.origin !== 'wss://desk.invalid' || !match || !terms[match[1]]?.includes(match[2])) {
      unexpected.push(`WebSocket ${socket.url()}`);
      return socket.close();
    }
    const wsKey = `${match[1]}:${match[2]}`;
    activeSockets.set(wsKey, socket);
    socketConnectCounts.set(wsKey, (socketConnectCounts.get(wsKey) || 0) + 1);
    socket.onClose(() => {
      if (activeSockets.get(wsKey) === socket) activeSockets.delete(wsKey);
    });
    socket.onMessage(msg => {
      try {
        const parsed = JSON.parse(String(msg));
        if (Array.isArray(parsed) && parsed[0] === 'ping') socket.send('["pong"]');
        if (Array.isArray(parsed) && parsed[0] === 'stdin') terminalInputs.push(parsed[1]);
        if (Array.isArray(parsed) && parsed[0] === 'set_size') terminalSizes.push({ term: match[2], rows: parsed[1], cols: parsed[2] });
      } catch {}
    });
    if (match[2] === '3') {
      // Simulate a long-running tmux session whose initial \x1b[?1049h rolled off Terminado's preopen_buffer
      const history = Array.from({ length: 300 }, (_, i) => `step ${i} loss=0.42\r\n`).join('');
      socket.send(JSON.stringify(['stdout', `\x1b[?1006h\x1b[?1000h\x1b[?1002h\x1b[0m${history}\x1b[24;1H ❐ tmux-train 0:bash*`]));
    } else {
      socket.send(JSON.stringify(['stdout', `\x1b[1;32m[${match[1]}:${match[2]}]\x1b[0m connected — GPU training ready\r\n$ `]));
    }
  });

  await context.route('**/*', async route => {
    const req = route.request(), method = req.method(), url = new URL(req.url()), p = url.pathname;
    const reject = async reason => {
      unexpected.push(`${method} ${url.href} (${reason})`);
      await route.abort('blockedbyclient');
    };
    try {
      if (url.origin !== origin) return await reject('outside fixture');
      if (p.startsWith('/jupyter/') && method === 'GET' && req.resourceType() === 'document') {
        const [, , id] = p.split('/');
        nativeLoads.push(p);
        if (labs.has(id) && p === labs.get(id).embed_url) return await route.fulfill(frame(labs.get(id).display_name));
      }
      if (method === 'GET' && (p === '/' || /^\/(?:vendor\/)?[\w.-]+\.(?:css|js|html|svg|png|webmanifest)$/.test(p))) {
        const name = p === '/' ? 'index.html' : p.slice(1);
        return await route.fulfill({ contentType: mime[path.extname(name)] + '; charset=utf-8', body: await fs.readFile(path.join(staticDir, name)) });
      }
      if (p === '/api/v1/bootstrap' && method === 'GET') {
        if (control.beforeBootstrap) await control.beforeBootstrap();
        return await route.fulfill({ json: { machines, preferences, presets, term_aliases, workspace } });
      }
      let mMatch;
      if ((mMatch = /^\/api\/v1\/machines\/([^/]+)\/gpu-idle$/.exec(p)) && method === 'GET') {
        const mId = decodeURIComponent(mMatch[1]);
        const mObj = machines.find(x => x.id === mId);
        if (!mObj) return await route.fulfill({ status: 404, json: { detail: '机器不存在' } });
        const hasGpu = (mObj.labs || []).some(l => (l.observed?.gpu_count || 0) > 0);
        if (!hasGpu) {
          return await route.fulfill({
            json: { machine_id: mId, display_name: mObj.display_name, has_gpu: false, gpu_count: 0, available: false, reason: '无GPU挂载', dashboard_url: null, direct_url: null, snapshot: null },
          });
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const nodeIp = mObj.labs?.[0]?.observed?.ip || '192.0.2.10';
        return await route.fulfill({
          json: {
            machine_id: mId,
            display_name: mObj.display_name,
            has_gpu: true,
            gpu_count: 8,
            available: true,
            reason: null,
            dashboard_url: `/gpu-idle/${mId}/`,
            direct_url: `http://${nodeIp}:8787`,
            snapshot: {
              timestamp: nowSec,
              mode: 'external',
              rules: { increase_below: 60, decrease_above: 90 },
              sample_stale_seconds: 90,
              nodes: [{
                node: nodeIp,
                age: 1.0,
                error: null,
                pdc: { alive: false, instances: [] },
                pdc_control: { state: 'observing', owned: false },
                gpus: [
                  { index: 0, util: 92, memory_used: 70000, memory_total: 81559, stale: false, processes: [{ owner: 'external' }] },
                  { index: 1, util: 84, memory_used: 62000, memory_total: 81559, stale: false, processes: [{ owner: 'external' }] },
                ],
              }],
              history: [
                { timestamp: nowSec - 120, average: 68, interval: 60, mode: 'external' },
                { timestamp: nowSec - 60, average: 79, interval: 10, mode: 'external' },
                { timestamp: nowSec, average: 88, interval: 10, mode: 'external' },
              ],
              node_history: { [nodeIp]: [[nowSec - 120, 68], [nowSec - 60, 79], [nowSec, 88]] },
              markers: [],
            },
          },
        });
      }
      if ((mMatch = /^\/gpu-idle\/([^/]+)\/api\/events$/.exec(p)) && method === 'GET') {
        return await route.fulfill({ status: 200, contentType: 'text/event-stream; charset=utf-8', body: ': keepalive\n\n' });
      }
      if (p === '/api/v1/configure/status' && method === 'GET') {
        const cfgMachines = machines.map((m, idx) => {
          const synced = Boolean(control.cfgSynced?.has(m.id));
          const isLatest = idx === 0 || synced;
          return {
            machine_id: m.id,
            display_name: m.display_name,
            lab_id: m.labs?.[0]?.id || null,
            reachable: m.status === 'online',
            offline: m.status !== 'online',
            home: '/home/demo',
            dir_exists: true,
            has_install_script: true,
            has_git: true,
            git_commit: isLatest ? '9f8e7d6aaaa' : '1a2b3c4bbbb',
            git_short: isLatest ? '9f8e7d6' : '1a2b3c4',
            commit_time: isLatest ? 2000 : 1000,
            commit_subject: isLatest ? 'latest' : 'old',
            dirty: false,
            dirty_files: [],
            state: m.status !== 'online' ? 'offline' : (isLatest ? 'latest' : 'old'),
            behind: !isLatest,
            recommended_source: idx === 0,
          };
        });
        return await route.fulfill({
          json: {
            bos_uri: 'bos://example-bucket/env/configure.tar',
            latest_commit: '9f8e7d6aaaa',
            latest_short: '9f8e7d6',
            latest_commit_time: 2000,
            recommended_source_id: machines[0]?.id || null,
            checked_at: Date.now() / 1000,
            machines: cfgMachines,
          },
        });
      }
      if (p === '/api/v1/configure/sync' && method === 'POST') {
        const body = req.postDataJSON();
        control.cfgSyncCalls = control.cfgSyncCalls || [];
        control.cfgSyncCalls.push(body);
        control.cfgSynced = control.cfgSynced || new Set();
        const targets = {};
        for (const tid of (body.target_machine_ids || [])) {
          control.cfgSynced.add(tid);
          targets[tid] = {
            machine_id: tid,
            display_name: machines.find(m => m.id === tid)?.display_name || tid,
            state: 'installing',
            message: '安装中…',
            git_short: '9f8e7d6',
            finished_at: null,
          };
        }
        const job = {
          job_id: 'cfg_smoke_1',
          mode: body.mode || 'broadcast',
          phase: 'distributing',
          source: { machine_id: body.source_machine_id, state: 'done', git_short: '9f8e7d6', message: '已上传 BOS' },
          targets,
        };
        control.cfgJob = job;
        return await route.fulfill({ json: { status: 'started', job_id: job.job_id, job } });
      }
      if (p.startsWith('/api/v1/configure/jobs/') && method === 'GET') {
        const job = control.cfgJob;
        if (!job) return await route.fulfill({ status: 404, json: { detail: 'missing' } });
        job.phase = 'done';
        for (const t of Object.values(job.targets || {})) {
          t.state = 'success';
          t.message = '安装完成';
          t.finished_at = Date.now() / 1000;
        }
        return await route.fulfill({ json: job });
      }
      if (p === '/api/v1/workspace' && method === 'GET') {
        return await route.fulfill({ json: { workspace } });
      }
      if (p === '/api/v1/workspace' && method === 'PUT') {
        workspace = req.postDataJSON();
        return await route.fulfill({ json: workspace });
      }
      if (p === '/api/v1/preferences' && method === 'PUT') {
        preferences = req.postDataJSON();
        return await route.fulfill({ json: preferences });
      }
      if (p === '/api/v1/machines/order' && method === 'PUT') {
        const ids = req.postDataJSON()?.machine_ids || [];
        const byId = new Map(machines.map(m => [m.id, m]));
        const reordered = [];
        for (const id of ids) {
          if (byId.has(id)) {
            reordered.push(byId.get(id));
            byId.delete(id);
          }
        }
        for (const rest of byId.values()) reordered.push(rest);
        machines.splice(0, machines.length, ...reordered);
        machineOrders.push(machines.map(m => m.id));
        return await route.fulfill({ json: { machine_ids: machines.map(m => m.id) } });
      }
      if (p === '/api/v1/register' && method === 'POST') {
        const body = req.postDataJSON();
        registerPosts.push(body.jupyter_url);
        const evalLab = makeLab('eval', 'eval', 'Eval Lab', 'eval.invalid', 4);
        const evalMachine = { id: 'eval', display_name: 'Eval GPU', host: 'eval.invalid', machine_count: 1, gpu_count: 4, note: '', status: 'online', labs: [evalLab] };
        machines.push(evalMachine);
        labs.set(evalLab.id, evalLab);
        return await route.fulfill({ json: { machine: evalMachine, lab_id: evalLab.id } });
      }
      if (p === '/api/v1/presets' && method === 'GET') {
        return await route.fulfill({ json: { presets } });
      }
      if (p === '/api/v1/presets' && method === 'POST') {
        const body = req.postDataJSON();
        const saved = { id: `preset-${presets.length + 1}`, ...body, created_at: '2026-12-09T10:00:00Z', updated_at: '2026-12-09T10:00:00Z' };
        presets.unshift(saved);
        presetSaves.push(saved);
        return await route.fulfill({ status: 201, json: saved });
      }
      const presetMatch = /^\/api\/v1\/presets\/([^/]+)$/.exec(p);
      if (presetMatch && method === 'PATCH') {
        const body = req.postDataJSON();
        const idx = presets.findIndex(item => item.id === presetMatch[1]);
        if (idx < 0) return await route.fulfill({ status: 404, json: { detail: 'not found' } });
        presets[idx] = { ...presets[idx], ...body, updated_at: '2026-12-09T10:05:00Z' };
        return await route.fulfill({ json: presets[idx] });
      }
      if (presetMatch && method === 'DELETE') {
        presets = presets.filter(item => item.id !== presetMatch[1]);
        return await route.fulfill({ status: 204 });
      }
      const delLabMatch = /^\/api\/v1\/labs\/([^/]+)$/.exec(p);
      if (delLabMatch && method === 'DELETE' && labs.has(delLabMatch[1])) {
        labDeletes.push(delLabMatch[1]);
        for (const m of machines) m.labs = m.labs.filter(l => l.id !== delLabMatch[1]);
        labs.delete(delLabMatch[1]);
        return await route.fulfill({ status: 204 });
      }
      const orderTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/order$/.exec(p);
      if (orderTermMatch && method === 'PUT' && labs.has(orderTermMatch[1])) {
        const lid = orderTermMatch[1];
        const names = req.postDataJSON()?.names || [];
        labs.get(lid).terminal_order = names.slice();
        terminalOrders.push({ lab_id: lid, names: names.slice() });
        return await route.fulfill({ json: { lab_id: lid, names } });
      }
      const foldedTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/folded$/.exec(p);
      if (foldedTermMatch && method === 'PUT' && labs.has(foldedTermMatch[1])) {
        const lid = foldedTermMatch[1];
        const names = req.postDataJSON()?.names || [];
        labs.get(lid).folded_terminals = names.slice();
        return await route.fulfill({ json: { lab_id: lid, names } });
      }
      const markedTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/marked$/.exec(p);
      if (markedTermMatch && method === 'PUT' && labs.has(markedTermMatch[1])) {
        const lid = markedTermMatch[1];
        const names = req.postDataJSON()?.names || [];
        labs.get(lid).marked_terminals = names.slice();
        return await route.fulfill({ json: { lab_id: lid, names } });
      }
      const batchTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/batch-delete$/.exec(p);
      if (batchTermMatch && method === 'POST' && labs.has(batchTermMatch[1])) {
        const lid = batchTermMatch[1];
        const names = req.postDataJSON()?.names || [];
        for (const n of names) terminalDeletes.push(`${lid}:${n}`);
        terms[lid] = (terms[lid] || []).filter(n => !names.includes(n));
        if (lid === 'training') trainingZombies = trainingZombies.filter(n => !names.includes(n));
        return await route.fulfill({ json: { deleted: names, failed: [], deleted_count: names.length, failed_count: 0 } });
      }
      const aliasTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/([^/]+)\/alias$/.exec(p);
      if (aliasTermMatch && method === 'PUT' && labs.has(aliasTermMatch[1])) {
        const key = `${aliasTermMatch[1]}:${aliasTermMatch[2]}`;
        const val = (req.postDataJSON()?.alias || '').trim();
        if (val) term_aliases[key] = val;
        else delete term_aliases[key];
        return await route.fulfill({ json: { lab_id: aliasTermMatch[1], name: aliasTermMatch[2], alias: val } });
      }
      const sizeTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/([^/]+)\/size$/.exec(p);
      if (sizeTermMatch && method === 'GET' && labs.has(sizeTermMatch[1])) {
        return await route.fulfill({ json: { rows: 40, cols: 140 } });
      }
      if (p === '/api/v1/terminals/http/poll' && method === 'GET') {
        const sidsParam = url.searchParams.get('sids') || '';
        const sidList = sidsParam.split(',').map(s => s.trim()).filter(Boolean);
        const hasReady = sidList.some(sid => {
          const s = httpSessions.get(sid);
          return !s || s.out.length > 0 || s.closed;
        });
        if (!hasReady) {
          await new Promise(r => setTimeout(r, 80));
        }
        const sessions = {};
        for (const sid of sidList) {
          const s = httpSessions.get(sid);
          if (!s) {
            sessions[sid] = { frames: [], closed: true, missing: true };
            continue;
          }
          const frames = s.out.splice(0, s.out.length);
          sessions[sid] = { frames, closed: s.closed, remote_size: { rows: 40, cols: 140 } };
        }
        return await route.fulfill({ json: { sessions } });
      }
      const httpOpenMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/([^/]+)\/http$/.exec(p);
      if (httpOpenMatch && method === 'POST') {
        const [, id, termName] = httpOpenMatch;
        if (!labs.has(id) || !terms[id]?.includes(termName)) return await route.fulfill({ status: 404, json: { detail: 'missing' } });
        const sid = `hs_${++httpSeq}`;
        httpSessions.set(sid, {
          id, termName, closed: false,
          out: [JSON.stringify(['stdout', `\x1b[1;32m[http:${id}:${termName}]\x1b[0m connected\r\n$ `])],
        });
        return await route.fulfill({ status: 201, json: { sid, remote_size: { rows: 40, cols: 140 } } });
      }
      const httpSidMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/([^/]+)\/http\/([^/]+)$/.exec(p);
      if (httpSidMatch) {
        const [, id, termName, sid] = httpSidMatch;
        const sess = httpSessions.get(sid);
        if (method === 'DELETE') {
          if (sess) sess.closed = true;
          httpSessions.delete(sid);
          return await route.fulfill({ status: 204 });
        }
        if (!sess || sess.id !== id || sess.termName !== termName) {
          return await route.fulfill({ status: 404, json: { detail: 'expired' } });
        }
        if (method === 'POST') {
          const body = req.postDataJSON();
          const list = Array.isArray(body?.frames) ? body.frames : (Array.isArray(body?.frame) ? [body.frame] : []);
          for (const frame of list) {
            if (Array.isArray(frame) && frame[0] === 'stdin') {
              terminalInputs.push(frame[1]);
              sess.out.push(JSON.stringify(['stdout', frame[1]]));
            } else if (Array.isArray(frame) && frame[0] === 'set_size') {
              terminalSizes.push({ term: termName, rows: frame[1], cols: frame[2] });
            }
          }
          return await route.fulfill({ status: 204 });
        }
        if (method === 'GET') {
          if (!sess.out.length && !sess.closed) {
            await new Promise(r => setTimeout(r, 80));
          }
          const frames = sess.out.splice(0, sess.out.length);
          return await route.fulfill({ json: { frames, closed: sess.closed } });
        }
      }
      const delTermMatch = /^\/api\/v1\/labs\/([^/]+)\/terminals\/([^/]+)$/.exec(p);
      if (delTermMatch && method === 'DELETE' && labs.has(delTermMatch[1])) {
        terminalDeletes.push(`${delTermMatch[1]}:${delTermMatch[2]}`);
        terms[delTermMatch[1]] = (terms[delTermMatch[1]] || []).filter(n => n !== delTermMatch[2]);
        return await route.fulfill({ status: 204 });
      }
      const uploadMatch = /^\/api\/v1\/labs\/([^/]+)\/files\/upload$/.exec(p);
      if (uploadMatch && method === 'PUT' && labs.has(uploadMatch[1])) {
        const upLabId = uploadMatch[1];
        const upPath = url.searchParams.get('path') || '';
        const upChunk = url.searchParams.get('chunk');
        const buf = req.postDataBuffer() || Buffer.alloc(0);
        fileUploads.push({ id: upLabId, path: upPath, chunk: upChunk ? Number(upChunk) : null, bytes: buf.length });
        const slash = upPath.lastIndexOf('/');
        const folder = slash >= 0 ? upPath.slice(0, slash) : '';
        const name = slash >= 0 ? upPath.slice(slash + 1) : upPath;
        const row = file(name, folder, 'file');
        const dirRows = files[upLabId][folder] || (files[upLabId][folder] = []);
        if (!dirRows.some(r => r.path === row.path)) dirRows.push(row);
        if (upPath.endsWith('.txt') || upPath.endsWith('.yaml')) fileContents[upPath] = buf.toString('utf8');
        return await route.fulfill({ json: row });
      }
      const [, id, action] = /^\/api\/v1\/labs\/([^/]+)\/(open|native|probe|directory|files|content|terminals)$/.exec(p) || [];
      if (!labs.has(id)) return await reject('unknown endpoint');
      if ((action === 'open' || action === 'native') && method === 'GET') return await route.fulfill(frame(labs.get(id).display_name));
      if (action === 'probe' && method === 'POST') return await route.fulfill({ json: labs.get(id) });
      if (action === 'terminals' && method === 'GET') {
        if (labs.get(id).status === 'offline') {
          return await route.fulfill({ status: 502, json: { detail: 'Jupyter server offline' } });
        }
        if (url.searchParams.get('include_workspace') === '1' && id === 'training') {
          const items = [
            ...terms[id].map((name, idx) => ({ name, open_in_lab: true, is_current: idx === 0, last_activity: '2026-12-09T10:00:00Z' })),
            ...trainingZombies.map(name => ({ name, open_in_lab: false, is_current: false, last_activity: '2026-09-01T00:00:00Z' })),
          ];
          labs.get(id).cached_terminals = items;
          return await route.fulfill({ json: { has_workspace: true, current: terms[id][0], items } });
        }
        const plainItems = (terms[id] || []).map(name => ({ name }));
        labs.get(id).cached_terminals = plainItems;
        return await route.fulfill({ json: plainItems });
      }
      if (action === 'content' && method === 'GET') {
        const fpath = url.searchParams.get('path') || '';
        return await route.fulfill({ json: { path: fpath, name: fpath.split('/').pop(), type: 'file', binary: false, writable: true, last_modified: '2026-12-09T10:00:00Z', content: fileContents[fpath] || '' } });
      }
      if (action === 'content' && method === 'PUT') {
        const body = req.postDataJSON();
        fileContents[body.path] = body.content;
        return await route.fulfill({ json: { path: body.path, writable: true, last_modified: '2026-12-09T10:05:00Z' } });
      }
      if (action === 'terminals' && method === 'POST') {
        terminalPosts.push(id);
        terms[id].push(createdName);
        return await route.fulfill({ status: 201, json: { name: createdName } });
      }
      if (action === 'directory' && method === 'GET') {
        const folder = url.searchParams.get('path') || '';
        if (Object.hasOwn(files[id], folder)) return await route.fulfill({ json: { path: folder, entries: files[id][folder] } });
      }
      if (action === 'files' && method === 'POST') {
        const body = req.postDataJSON();
        filePosts.push({ id, ...body });
        files[id][body.path].push(createdFile);
        return await route.fulfill({ status: 201, json: createdFile });
      }
      await reject('unsupported fixture request');
    } catch (error) {
      await reject(error.message);
    }
  });

  return {
    training, review, build, terms,
    terminalPosts, terminalDeletes, labDeletes, filePosts, fileUploads, registerPosts, presetSaves, machineOrders, terminalOrders,
    terminalInputs, terminalSizes, nativeLoads, createdName, createdFile, unexpected, control,
    activeSockets, socketConnectCounts,
  };
}

const rect = locator => locator.evaluate(el => {
  const { x, y, right, bottom, width, height } = el.getBoundingClientRect();
  return { x, y, right, bottom, width, height };
});

async function settleAnimations(page) {
  await page.evaluate(async () => {
    const anims = document.getAnimations();
    await Promise.all(anims.map(a => a.finished.catch(() => {})));
  });
  await page.waitForTimeout(320);
}

async function run() {
  const screenshots = await fs.mkdtemp('/tmp/jlab-smoke-');
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', locale: 'zh-CN' });
    const fixture = await installFixtures(context);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    const sessions = page.locator('#session-list');
    const files = page.locator('#file-list');
    const termBtn = (groupText, name) =>
      sessions.locator('.lab-group').filter({ hasText: groupText }).getByRole('button', { name: new RegExp(`打开.*终端 ${name}$`) });
    const termRow = (groupText, name) =>
      sessions.locator('.lab-group').filter({ hasText: groupText }).locator('.session-row').filter({ has: page.getByRole('button', { name: new RegExp(`打开.*终端 ${name}$`) }) });
    const screenshot = name => page.screenshot({ path: path.join(screenshots, `${name}.png`) });

    try {
      // 1. Boot & Codex/Gemini Unified Left Sidebar Check
      await page.goto(origin);
      await page.locator('#shell').waitFor();
      assert.deepEqual(fixture.nativeLoads, [], 'startup must NEVER auto-embed full /jupyter/.../lab');
      assert.equal(await page.locator('#inspector').isVisible(), false, 'right inspector drawer collapsed by default for spacious stage');
      await page.locator('.hero-card').waitFor();

      const [sbRect, wsRect] = await Promise.all([rect(page.locator('#session-panel')), rect(page.locator('.workspace'))]);
      assert.ok(sbRect.width >= 220 && wsRect.x >= sbRect.right - 1 && wsRect.width > 1000, 'spacious Codex-style sidebar + central stage');

      // Active terminals listed; zombie terminals collapsed
      await termBtn('Training Lab', '1').waitFor();
      await termBtn('Training Lab', '3').waitFor();
      await termBtn('Build CPU', 'builder').waitFor();
      assert.equal(await sessions.getByRole('button', { name: /终端 zombie-01/ }).count(), 0, 'zombie terminals collapsed');
      await sessions.getByText(/2 个后台历史终端$/).waitFor();
      await screenshot('01-welcome-hero');

      // 2. Add Machine Flow (接入机器 / JupyterLab)
      await page.locator('#add-machine').click();
      await page.locator('#register-dialog[open]').waitFor();
      await page.locator('#register-form input[name="jupyter_url"]').fill('https://eval.invalid/lab?token=eval-secret-token');
      await page.locator('#register-form button[type="submit"]').click();
      await page.locator('#register-dialog').waitFor({ state: 'hidden' });
      assert.equal(fixture.registerPosts.length, 1);
      await termBtn('Eval GPU', 'eval-loop').waitFor();
      await termBtn('Eval GPU', 'monitor').waitFor();

      // 3. Click Terminals Sequentially -> Pop Open & Auto-Tile Rounded Windows (1 -> 2 -> 3 -> 4) with ZERO iframes!
      await termBtn('Training Lab', '1').click();
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 1, '1st terminal pops open 1 rounded window');
      assert.equal(await page.locator('iframe[src*="terminal.html"]').count(), 0, 'terminals mount directly in DOM with ZERO iframes');
      const term1Layer = page.locator('.jld-direct-term[data-jld-target="1"]:visible');
      await term1Layer.getByText('已连接', { exact: true }).waitFor();
      assert.equal(await term1Layer.locator('.xterm-accessibility-tree').count(), 0, 'xterm screenReaderMode DOM tree must be disabled for 60fps smooth scrolling');
      await page.waitForFunction(() => true);
      assert.ok(fixture.terminalSizes.some(s => s.term === '1' && s.rows > 10 && s.cols > 20), 'desktop pane auto-fits PTY immediately like JupyterLab FitAddon');
      // Verify browser favicon logo & orange active-window border!
      assert.equal(await page.locator('link[rel="icon"][href="/favicon.svg"]').count(), 1, 'browser favicon logo linked');
      const activeBorderColor = await page.locator('.jld-pane[data-active]').first().evaluate(el => getComputedStyle(el).borderColor);
      assert.match(activeBorderColor, /rgb\(251,\s*146,\s*60\)|rgb\(249,\s*115,\s*22\)/, `active window orange surround border=${activeBorderColor}`);
      const winRadius = await page.locator('.jld-pane:visible').first().evaluate(el => parseFloat(getComputedStyle(el).borderRadius));
      assert.ok(winRadius >= 4 && winRadius <= 8, `crisp architectural window radius=${winRadius}px`);

      // Test Bottom-Left Settings Button (#settings-btn next to #theme-toggle) & Font Configuration Modal (NO mouse-wheel zoom!)
      assert.equal(await page.locator('#font-size-ctrl').count(), 0, 'font buttons removed from top toolbar');
      await page.locator('.sb-foot #settings-btn').click();
      await page.locator('#settings-dialog[open]').waitFor();
      assert.equal(await page.locator('#set-font-val').textContent(), '14 px');
      assert.equal(await page.locator('#set-copy-on-select').isChecked(), true, 'copyOnSelect enabled by default');
      await page.locator('#set-font-inc').click();
      await page.locator('#set-font-inc').click();
      assert.equal(await page.locator('#set-font-val').textContent(), '16 px', 'font size increased to 16px in settings');
      await page.locator('#set-font-family').selectOption('jupyter-native');
      await page.locator('#set-copy-on-select').uncheck();
      assert.equal(await page.locator('#set-copy-on-select').isChecked(), false, 'copyOnSelect can be turned off');
      await page.locator('#settings-dialog button[type="submit"]').click();
      await page.locator('#settings-dialog').waitFor({ state: 'hidden' });

      // When copyOnSelect is turned OFF, Shift+Drag selects text WITHOUT auto-copying!
      const screenBox = await rect(term1Layer.locator('.xterm-screen'));
      await page.keyboard.down('Shift');
      await page.mouse.move(screenBox.x + 12, screenBox.y + 10);
      await page.mouse.down();
      await page.mouse.move(screenBox.x + 150, screenBox.y + 10, { steps: 5 });
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await page.waitForTimeout(80);
      assert.equal(await term1Layer.locator('.term-hud[data-copied="1"]').count(), 0, 'copyOnSelect=false must not auto-copy on drag');

      // Re-open settings -> click Reset -> restores 14px AND copyOnSelect=true (default ON)!
      await page.locator('.sb-foot #settings-btn').click();
      await page.locator('#settings-dialog[open]').waitFor();
      await page.locator('#settings-reset').click();
      assert.equal(await page.locator('#set-font-val').textContent(), '14 px', 'settings reset restores 14px');
      assert.equal(await page.locator('#set-copy-on-select').isChecked(), true, 'settings reset restores copyOnSelect=true');
      await page.locator('#settings-dialog button[type="submit"]').click();
      await page.locator('#settings-dialog').waitFor({ state: 'hidden' });

      // Verify Ctrl+Wheel does NOT zoom terminal font size (1.不要鼠标缩放)
      const termBoxNoZoom = await rect(term1Layer.locator('.xterm-screen'));
      await page.mouse.move(termBoxNoZoom.x + 60, termBoxNoZoom.y + 30);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -120);
      await page.keyboard.up('Control');
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('jlx:ui:v1') || '{}').termFontSize), 14, 'Ctrl+Wheel must NOT zoom terminal font size');

      // Test Shift + Drag Mouse Selection with copyOnSelect=true -> Auto Copy to Clipboard!
      await page.keyboard.down('Shift');
      await page.mouse.move(screenBox.x + 12, screenBox.y + 10);
      await page.mouse.down();
      await page.mouse.move(screenBox.x + 180, screenBox.y + 10, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await term1Layer.locator('.term-hud[data-copied="1"]').waitFor();

      // Test 1:1 @jupyterlab/terminal Keyboard Parity:
      // 1) With selection active, Ctrl+C copies & clears selection WITHOUT sending SIGINT (\x03)!
      const inputsBeforeCtrlC = fixture.terminalInputs.length;
      await term1Layer.locator('.xterm-helper-textarea').focus();
      await page.keyboard.press('Control+c');
      assert.equal(fixture.terminalInputs.slice(inputsBeforeCtrlC).includes('\x03'), false, 'Ctrl+C with selection must copy instead of sending SIGINT');
      // 2) Immediately pressing Ctrl+C again (selection cleared) sends SIGINT (\x03)!
      await page.keyboard.press('Control+c');
      assert.ok(fixture.terminalInputs.slice(inputsBeforeCtrlC).includes('\x03'), '2nd Ctrl+C with no selection sends SIGINT (\\x03)');
      // 3) Readline/tmux Alt+B and Alt+W inside terminal are NEVER hijacked by outer JLX workbench!
      await page.keyboard.press('Alt+b');
      await page.keyboard.press('Alt+w');
      assert.equal(await page.locator('#shell').evaluate(el => el.classList.contains('left-collapsed')), false, 'Alt+B inside terminal must NOT collapse sidebar');
      assert.equal(await page.locator('.jld-pane:visible').count(), 1, 'Alt+W inside terminal must NOT close terminal window');

      // 4) Machine Liveness OK -> Terminal Auto-Reconnects (`机器探活ok -> 终端保连接`)!
      const connectsBeforeDrop = fixture.socketConnectCounts.get('training:1') || 1;
      fixture.activeSockets.get('training:1')?.close({ code: 1001, reason: 'idle gateway timeout' });
      await term1Layer.getByText('已连接', { exact: true }).waitFor();
      assert.ok((fixture.socketConnectCounts.get('training:1') || 0) > connectsBeforeDrop, 'terminal auto-reconnected seamlessly when machine probe is OK');

      // 5) Machine Killed / Offline (even when backend probe wrote capabilities.terminals = false!) ->
      // Residual terminal list stays visible & grayed out, machine header shows red "（断连）" + native reconnect/delete icon buttons (NO bulky .lab-offline-bar!),
      // open dot is gray (not green), clicking any residual terminal opens empty "机器已断连" big-icon view, and reloading while offline keeps both residual list & open pane!
      const connectsBeforeKill = fixture.socketConnectCounts.get('training:1');
      fixture.training.status = 'offline';
      fixture.training.capabilities = { status: false, contents: false, kernels: false, terminals: false };
      fixture.activeSockets.get('training:1')?.close({ code: 1001, reason: 'machine killed' });
      await term1Layer.locator('.term-offline-view:visible').waitFor();
      assert.equal(await term1Layer.locator('.term-offline-title').textContent(), '机器已断连');
      assert.equal(await term1Layer.locator('.term-offline-ico svg').count(), 1, 'offline terminal renders big graphic icon + text');
      assert.equal(await term1Layer.locator('.jlt-reconnect:visible').count(), 0, 'reconnection is machine-level, not per-terminal');
      assert.equal(await page.locator('.jld-pane:visible').count(), 1, 'offline terminal window stays open (not auto-closed)');

      const trainingGroup = sessions.locator('.lab-group').filter({ hasText: 'Training Lab' });
      await trainingGroup.locator('.status-dot[data-status="offline"]').waitFor();
      await trainingGroup.locator('.lab-offline-tag').waitFor();
      assert.equal(await trainingGroup.locator('.lab-offline-tag').textContent(), '（断连）');
      assert.equal(await trainingGroup.locator('.lab-offline-bar').count(), 0, 'no redundant extra offline button banner');
      assert.equal(await trainingGroup.locator('.lab-head .lab-reconnect').isVisible(), true, 'native machine reconnect icon button visible');
      assert.equal(await trainingGroup.locator('.lab-head .lab-remove').isVisible(), true, 'native machine remove icon button visible');
      assert.equal(await trainingGroup.getByText('未提供终端能力').count(), 0, 'offline machine must NEVER say 未提供终端能力');
      assert.equal(await trainingGroup.locator('.session-row.is-offline').count(), 3, 'residual terminal list remains visible & grayed out');
      assert.equal(await termRow('Training Lab', '1').locator('.open-win-dot.is-offline').count(), 1, 'open dot in sidebar is gray when offline');
      assert.equal(await page.locator('.jld-tab[data-offline]').count(), 1, 'window tab dot is also gray when offline');

      // Click another residual terminal ('3') while machine is offline -> opens empty white-surface "机器已断连" big-icon view on the right!
      await termBtn('Training Lab', '3').click();
      const term3OfflineLayer = page.locator('.jld-direct-term[data-jld-target="3"]:visible');
      await term3OfflineLayer.locator('.term-offline-view:visible').waitFor();
      assert.equal(await term3OfflineLayer.locator('.term-offline-title').textContent(), '机器已断连');
      assert.equal(fixture.socketConnectCounts.get('training:3') || 0, 0, 'clicking residual offline terminal does not spam WebSocket connects');

      // Reload page WHILE machine is still offline -> residual gray terminal list AND open disconnected terminal windows both survive reload!
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#shell').waitFor();
      await trainingGroup.locator('.lab-offline-tag').waitFor();
      assert.equal(await trainingGroup.locator('.session-row.is-offline').count(), 3, 'residual gray terminal list survives browser reload while machine is offline');
      await term3OfflineLayer.locator('.term-offline-view:visible').waitFor();
      await page.waitForTimeout(550);
      assert.equal(fixture.socketConnectCounts.get('training:1'), connectsBeforeKill, 'killed machine must NOT spin endless WebSocket reconnect attempts');

      // Bring machine back online, BUT simulate that '3' vanished during reboot while '1' survived!
      // Reconnecting machine must: (a) update sidebar to real live list (without '3'), (b) mark open '3' as '终端已结束' with ZERO WS dials, (c) reconnect surviving '1'!
      fixture.training.status = 'online';
      fixture.training.capabilities = { contents: true, terminals: true };
      fixture.terms.training = ['1', '5'];
      await trainingGroup.locator('.lab-head .lab-reconnect').click();
      await term3OfflineLayer.locator('.term-offline-title').filter({ hasText: '终端已结束' }).waitFor();
      assert.equal(fixture.socketConnectCounts.get('training:3') || 0, 0, 'vanished terminal does not dial dead WebSocket after machine reconnect');
      assert.equal(await termBtn('Training Lab', '3').count(), 0, 'sidebar reflects real live terminal list after machine reconnect');
      // Close vanished '3' tab -> surviving '1' is now visible and connected!
      await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab').filter({ hasText: '终端 3' }).locator('.jld-tab-close').click();
      await term1Layer.getByText('已连接', { exact: true }).waitFor();
      assert.equal(await term1Layer.locator('.term-offline-view:visible').count(), 0, 'offline graphic clears on machine reconnect');
      assert.equal(await trainingGroup.locator('.lab-offline-tag').count(), 0, 'red （断连） label clears on reconnect');
      assert.equal(await termRow('Training Lab', '1').locator('.open-win-dot:not(.is-offline)').count(), 1, 'open dot returns to online green on reconnect');
      // Restore '3' in mock server for subsequent tmux / multi-tab steps
      fixture.terms.training = ['1', '3', '5'];
      await page.locator('#refresh-sessions').click();
      await termBtn('Training Lab', '3').waitFor();

      // Verify exact PTY inner-box fit: xterm-screen never overflows .xterm clientHeight/clientWidth (zero clipped bottom tmux row or right column!)
      const fitMetrics = await term1Layer.evaluate(layer => {
        const xterm = layer.querySelector('.xterm');
        const vp = layer.querySelector('.xterm-viewport');
        const screen = layer.querySelector('.xterm-screen');
        return {
          xtermH: xterm.clientHeight,
          vpW: vp.clientWidth,
          screenH: screen.offsetHeight,
          screenW: screen.offsetWidth,
        };
      });
      assert.ok(fitMetrics.screenH <= fitMetrics.xtermH && fitMetrics.screenH > fitMetrics.xtermH - 28, `PTY rows fit inner height without bottom clipping: ${JSON.stringify(fitMetrics)}`);
      assert.ok(fitMetrics.screenW <= fitMetrics.vpW && fitMetrics.screenW > fitMetrics.vpW - 20, `PTY cols fit inner width without right clipping: ${JSON.stringify(fitMetrics)}`);

      // Verify concise right-click menu on unopened terminal ('新建至当前窗口' / '新建至新窗口' / '重命名')
      await termRow('Training Lab', '3').click({ button: 'right' });
      await page.locator('#app-ctx-menu:visible').getByRole('menuitem', { name: '新建至当前窗口', exact: true }).waitFor();
      await page.locator('#app-ctx-menu:visible').getByRole('menuitem', { name: '新建至新窗口', exact: true }).waitFor();
      await page.locator('#app-ctx-menu:visible').getByRole('menuitem', { name: '重命名', exact: true }).waitFor();
      await page.keyboard.press('Escape');

      // Plain click on 2nd terminal -> DEFAULT STACKS into current active window!
      await termBtn('Training Lab', '3').click();
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 1, 'plain click stacks terminal into current active window');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab').count(), 2, 'Window 1 now has 2 stacked tabs');

      // Verify right-click menu on already-open terminal switches to '移动至当前窗口' / '移动至新窗口'
      await termRow('Training Lab', '3').click({ button: 'right' });
      await page.locator('#app-ctx-menu:visible').getByRole('menuitem', { name: '移动至当前窗口', exact: true }).waitFor();
      await page.locator('#app-ctx-menu:visible').getByRole('menuitem', { name: '移动至新窗口', exact: true }).waitFor();
      await page.keyboard.press('Escape');

      // Shift + Click on '3' -> splits/moves into a NEW 2nd window!
      await termBtn('Training Lab', '3').click({ modifiers: ['Shift'] });
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 2, 'Shift+click splits terminal into 2nd side-by-side window');

      // Verify tmux terminal ('3', missing 1049h in preopen_buffer) recovered Alternate Screen (no fake scrollbar!) AND forwards wheel packets smoothly!
      const term3Layer = page.locator('.jld-direct-term[data-jld-target="3"]:visible');
      await term3Layer.getByText('已连接', { exact: true }).waitFor();
      const vpMetrics = await term3Layer.locator('.xterm-viewport').evaluate(vp => ({ sh: vp.scrollHeight, ch: vp.clientHeight }));
      assert.ok(vpMetrics.sh <= vpMetrics.ch + 2, `tmux Alternate Screen must have zero fake scrollback (scrollHeight=${vpMetrics.sh}, clientHeight=${vpMetrics.ch})`);
      const inputsBeforeWheel = fixture.terminalInputs.length;
      const tmuxBox = await rect(term3Layer.locator('.xterm-screen'));
      await page.mouse.move(tmuxBox.x + 80, tmuxBox.y + 60);
      await page.mouse.wheel(0, -50);
      await page.mouse.wheel(0, -50);
      await page.waitForTimeout(60);
      const wheelFrames = fixture.terminalInputs.slice(inputsBeforeWheel);
      assert.ok(wheelFrames.some(f => f.startsWith('\x1b[<64;')), `tmux wheel scrolling must emit SGR mouse wheel packets, got: ${JSON.stringify(wheelFrames)}`);

      // Shift + Click opens 3rd & 4th cross-machine windows!
      await termBtn('Build CPU', 'builder').click({ modifiers: ['Shift'] });
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 3, 'Shift+click 3rd terminal auto-tiles to 3 windows');

      await termBtn('Eval GPU', 'eval-loop').click({ modifiers: ['Shift'] });
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 4, 'Shift+click 4th cross-machine terminal auto-tiles to 4 windows');

      // 4. Preset Snap Layout Bar removed; verify 4-window quad auto-tiling & Resize Window Divider
      assert.equal(await page.locator('#layout').count(), 0, 'top preset layout bar is removed');
      const panes4 = page.locator('.jld-pane:visible');
      assert.equal(await panes4.count(), 4);
      const [r0, r1, r2, r3] = await Promise.all([0, 1, 2, 3].map(i => rect(page.locator(`.jld-pane[data-jld-slot="${i}"]`))));
      assert.ok(r1.x > r0.right && r2.y > r0.bottom && r3.x > r2.right, '4-window quad geometry');

      // Drag vertical divider right by 80px to resize windows (grab upper quarter to avoid quad center intersection)
      const vDiv = page.locator('.jld-divider-x:visible').first();
      const divBox = await rect(vDiv);
      const dragY = divBox.y + divBox.height * 0.25;
      await page.mouse.move(divBox.x + divBox.width / 2, dragY);
      await page.mouse.down();
      await page.mouse.move(divBox.x + divBox.width / 2 + 80, dragY, { steps: 8 });
      await page.mouse.up();
      const r0After = await rect(page.locator('.jld-pane[data-jld-slot="0"]'));
      assert.ok(r0After.width - r0.width > 50, 'dragging vertical divider resizes rounded windows smoothly');
      await screenshot('02-quad-cross-machine');

      // Test Zoom (放大 / 缩小还原)
      await page.locator('.jld-pane[data-jld-slot="0"] .jld-zoom').click();
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 1, 'zoom maximizes window');
      await page.locator('.jld-pane[data-jld-slot="0"] .jld-zoom').click();
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 4, 'unzoom restores 4-window layout');

      // 5. Edge-Browser Multi-Tab Stacking & Cross-Window Tab Drag-and-Drop!
      // Drag 4th window's tab into Window 3 so 4 windows cleanly collapse into 3 windows with 2 stacked tabs in Window 3!
      const slot3Tab = page.locator('.jld-pane[data-jld-slot="3"] .jld-tab').first();
      const s3Box = await rect(slot3Tab);
      const s2Box = await rect(page.locator('.jld-pane[data-jld-slot="2"]'));
      await page.mouse.move(s3Box.x + s3Box.width / 2, s3Box.y + s3Box.height / 2);
      await page.mouse.down();
      await page.mouse.move(s2Box.x + s2Box.width / 2, s2Box.y + s2Box.height / 2, { steps: 10 });
      await page.mouse.up();
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 3, '3 windows visible after merging 4th window into 3rd');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="1"] .jld-tab').count(), 2, 'merged 4th window cleanly as 2nd tab in left-bottom window (left-2-right-1)');

      // Stack 2 more terminals into Column 1 (`窗口 1`, slot 0) so Column 1 has 3 browser tabs!
      // Method A: Click `+` (.jld-tab-add) right in Column 1's tab bar -> first row is `新建远端终端` with machine submenu on right
      await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab-add').click();
      const addMenu = page.locator('.jld-ctx-menu:not(.jld-ctx-submenu):visible');
      const firstAddItem = addMenu.getByRole('menuitem').first();
      assert.match(await firstAddItem.textContent(), /新建远端终端/, 'first row in window + menu is 新建远端终端');
      await firstAddItem.hover();
      const addSubmenu = page.locator('.jld-ctx-submenu:visible');
      await addSubmenu.waitFor();
      const addMenuBox = await addMenu.boundingBox();
      const addSubBox = await addSubmenu.boundingBox();
      assert.ok(addSubBox && addMenuBox && addSubBox.x >= addMenuBox.x + addMenuBox.width - 2, 'machine submenu opens to the right of 新建远端终端');
      assert.ok((await addSubmenu.getByRole('menuitem', { name: /Eval GPU/ }).count()) === 1, 'machine submenu lists other machines (Eval GPU)');
      assert.ok((await addSubmenu.getByRole('menuitem', { name: /Build CPU/ }).count()) === 1, 'machine submenu lists Build CPU');
      // Hovering a regular item closes the submenu, then click `终端 5`
      await addMenu.getByRole('menuitem', { name: /终端 5/ }).hover();
      assert.equal(await page.locator('.jld-ctx-submenu:visible').count(), 0, 'hovering sibling menu item closes submenu');
      await addMenu.getByRole('menuitem', { name: /终端 5/ }).click();
      assert.equal(await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab').count(), 2, 'Column 1 now has 2 stacked tabs');

      // Method B: Drag `终端 monitor` from Left Sidebar directly onto Column 1 to stack as 3rd tab!
      const monitorEntry = termBtn('Eval GPU', 'monitor');
      const mBox = await rect(monitorEntry);
      const col1Box = await rect(page.locator('.jld-pane[data-jld-slot="0"]'));
      await page.mouse.move(mBox.x + mBox.width / 2, mBox.y + mBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(col1Box.x + col1Box.width / 2, col1Box.y + col1Box.height / 2, { steps: 10 });
      assert.ok(await page.locator('.jld-drop-indicator').isVisible(), 'drop indicator appears when dragging onto window');
      await page.mouse.up();
      await settleAnimations(page);

      // Verify Column 1 has 3 tabs (`终端 1`, `终端 5`, `终端 monitor`), ONLY 1 active & visible at a time!
      const col1Tabs = page.locator('.jld-pane[data-jld-slot="0"] .jld-tab');
      assert.equal(await col1Tabs.count(), 3, 'Column 1 has 3 stacked Edge-style tabs');
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="monitor"]:visible').count(), 1, 'active tab monitor is displayed');
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="1"]:visible').count(), 0, 'inactive tab 1 is hidden');
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="5"]:visible').count(), 0, 'inactive tab 5 is hidden');

      // Click Tab 0 (`终端 1`) in Column 1 -> switches immediately to `终端 1`!
      await col1Tabs.nth(0).click();
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="1"]:visible').count(), 1, 'clicking tab 1 displays terminal 1');
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="monitor"]:visible').count(), 0, 'terminal monitor hidden after tab switch');

      // Test Far-Left Square All-Tabs Dropdown Button (.jld-tabs-menu-btn) on Column 1!
      await page.locator('.jld-pane[data-jld-slot="0"] .jld-tabs-menu-btn').click();
      assert.equal(await page.locator('.jld-ctx-menu:visible .jld-tab-menu-row').count(), 3, 'far-left square dropdown lists all 3 tabs in Window 1');
      await page.locator('.jld-ctx-menu:visible .jld-tab-menu-row').filter({ hasText: '终端 monitor' }).locator('.jld-tab-menu-main').click();
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="monitor"]:visible').count(), 1, 'selecting tab from far-left dropdown activates it');
      await col1Tabs.nth(0).click();
      await screenshot('03-cols3-stacked-edge-tabs');

      // Test Same-Window Sliding Tab Reorder Animation & Position Slot ('第 2 位')!
      const tab1ForSlide = col1Tabs.nth(0);
      const tab2ForSlide = col1Tabs.nth(1);
      const t1Box = await rect(tab1ForSlide);
      const t2Box = await rect(tab2ForSlide);
      await page.mouse.move(t1Box.x + t1Box.width / 2, t1Box.y + t1Box.height / 2);
      await page.mouse.down();
      await page.mouse.move(t2Box.x + t2Box.width - 6, t2Box.y + t2Box.height / 2, { steps: 10 });
      assert.ok(await page.locator('.jld-tab-insert-slot').isVisible(), 'orange sliding tab landing slot is visible');
      assert.equal(await page.locator('.jld-tab-insert-badge').textContent(), '第 2 位', 'tab landing badge clearly indicates position #2');
      const siblingTransform = await tab2ForSlide.evaluate(el => el.style.transform);
      assert.match(siblingTransform, /translate3d\(-/, `sibling tab slides left to make room: transform=${siblingTransform}`);
      await page.mouse.up();
      await settleAnimations(page);
      assert.match(await col1Tabs.nth(1).textContent(), /终端 1/, 'tab 1 reordered cleanly into position #2');

      // Drag `终端 5` tab from Window 1 (`slot 0`) into Window 3 (`slot 2`, right column) — Edge Browser cross-window tab move!
      const tab5 = col1Tabs.filter({ hasText: '终端 5' });
      const tab5Box = await rect(tab5);
      const col3Box = await rect(page.locator('.jld-pane[data-jld-slot="2"]'));
      await page.mouse.move(tab5Box.x + tab5Box.width / 2, tab5Box.y + tab5Box.height / 2);
      await page.mouse.down();
      await page.mouse.move(col3Box.x + col3Box.width / 2, col3Box.y + col3Box.height / 2, { steps: 12 });
      assert.ok(await page.locator('.jld-drag-ghost').isVisible(), 'tab drag ghost visible');
      assert.match(await page.locator('.jld-drop-badge').textContent(), /移入窗口 3 标签栏/, 'drop badge confirms cross-window tab move');
      await page.mouse.up();
      await settleAnimations(page);

      assert.equal(await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab').count(), 2, 'Window 1 now has 2 tabs after moving tab out');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="2"] .jld-tab').count(), 2, 'Window 3 now has 2 stacked tabs after receiving dragged tab');
      assert.equal(await page.locator('.jld-direct-term[data-jld-target="5"]:visible').count(), 1, 'moved tab 5 is active in Window 3');

      // 6. Static Desktop Snapshot (`桌面快照 ▾`) Dropdown & Save ("训练评估loop1")!
      assert.equal(await page.locator('#clear-windows-btn').count(), 0, 'legacy clear-windows button removed');
      assert.equal(await page.locator('#preset-section').count(), 0, 'duplicate sidebar preset section removed');
      await page.locator('#snapshot-menu-btn').click();
      await page.locator('#snapshot-popover:visible').waitFor();
      assert.equal(await page.locator('#preset-dialog[open]').count(), 0, 'clicking 桌面快照 opens dropdown menu without immediately snapshotting');
      await page.locator('#save-snapshot-action').click();
      await page.locator('#preset-dialog[open]').waitFor();
      await page.locator('#preset-form input[name="preset_name"]').fill('训练评估loop1');
      await page.locator('#preset-form button[type="submit"]').click();
      await page.locator('#preset-dialog').waitFor({ state: 'hidden' });

      // Verify snapshot appears in `桌面快照 ▾` dropdown with cross-machine badge
      await page.locator('#snapshot-menu-btn').click();
      const snapRow = page.locator('#snapshot-popover:visible .tb-pop-row').filter({ hasText: '训练评估loop1' });
      await snapRow.waitFor();
      assert.match(await snapRow.locator('.tb-pop-badge').textContent(), /3机·3窗·6页/, 'snapshot badge shows cross-machine windows & stacked tabs');
      await page.keyboard.press('Escape');

      // 7. Dynamic Multi-Desktops (`新建桌面 ▾`) vs Static Snapshots (`桌面快照 ▾`) + Offline Empty-Slot Placeholder!
      // Modify Desktop 1 dynamically: close `终端 5` tab in Column 2 -> Desktop 1 now has 5 tabs (UI-only close, NO DELETE, AND closes local WebSocket so closed tabs never clamp PTY size in terminado!)
      assert.equal(Boolean(fixture.activeSockets.get('training:5')), true, 'training:5 WebSocket active while tab is open');
      await page.locator('.jld-pane[data-jld-slot="2"] .jld-tab').filter({ hasText: '终端 5' }).locator('.jld-tab-close').click();
      assert.equal(await page.locator('.jld-pane[data-jld-slot="2"] .jld-tab').count(), 1, 'Window 3 remains open with 1 tab');
      await page.waitForTimeout(60);
      assert.equal(Boolean(fixture.activeSockets.get('training:5')), false, 'closing tab closes its WebSocket so closed panes never clamp PTY size');
      assert.deepEqual(fixture.terminalDeletes, [], 'closing a tab MUST NOT kill the remote terminal');

      // Click `新建桌面 ▾` -> opens dropdown menu (does NOT immediately wipe screen!), then click `新建空白桌面` -> switches to `桌面 2`!
      assert.equal(await page.locator('#current-desktop-tag').textContent(), '桌面 1');
      await page.locator('#desktop-menu-btn').click();
      await page.locator('#desktop-popover:visible').waitFor();
      assert.equal(await page.locator('.jld-pane:visible').count(), 3, 'clicking 新建桌面 button opens menu without wiping screen');
      await page.locator('#new-desktop-action').click();
      await page.locator('.hero-card').waitFor();
      assert.equal(await page.locator('#current-desktop-tag').textContent(), '桌面 2', 'switched to newly created 桌面 2');
      assert.deepEqual(fixture.terminalDeletes, [], 'creating a new desktop MUST NOT kill any remote terminals');

      // Open 1 window on `桌面 2` (`Training Lab: 1`)
      await termBtn('Training Lab', '1').click();
      await settleAnimations(page);
      assert.equal(await page.locator('.jld-pane:visible').count(), 1, '桌面 2 has 1 window');

      // Switch back to `桌面 1` via `新建桌面 ▾` dropdown -> dynamically restores `桌面 1`'s modified 3-column, 5-tab layout!
      await page.locator('#desktop-menu-btn').click();
      await page.locator('#desktop-popover:visible .tb-pop-row').filter({ hasText: '桌面 1' }).locator('.tb-pop-main').click();
      assert.equal(await page.locator('#current-desktop-tag').textContent(), '桌面 1');
      assert.equal(await page.locator('.jld-pane:visible').count(), 3, '桌面 1 dynamically remembered its 3-column layout');
      assert.equal(await page.locator('.jld-pane .jld-tab').count(), 5, '桌面 1 dynamically remembered its modified 5-tab state');

      // Test Offline / Down JupyterLab Empty-Slot Preservation:
      // Simulate `Training Lab` going offline, refresh sessions, then load static snapshot `"训练评估loop1"` ->
      // 3-column layout is preserved, and Column 2 (which only had Training Lab terminals) renders as clean empty layout placeholder!
      fixture.training.status = 'offline';
      await page.locator('#refresh-sessions').click();
      await sessions.locator('.lab-group').filter({ hasText: 'Training Lab' }).locator('.status-dot[data-status="offline"]').waitFor();
      await page.locator('#snapshot-menu-btn').click();
      await page.locator('#snapshot-popover:visible .tb-pop-row').filter({ hasText: '训练评估loop1' }).locator('.tb-pop-main').click();
      assert.equal(await page.locator('.jld-pane:visible').count(), 3, '3-column layout preserved even when 1 JupyterLab is down');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="2"]').getAttribute('data-kind'), 'empty', 'offline machine slot renders as clean empty layout placeholder');

      // Bring `Training Lab` back online and restore static snapshot `"训练评估loop1"` -> ALL 3 columns & ALL 6 tabs restore!
      fixture.training.status = 'online';
      await page.locator('#refresh-sessions').click();
      await sessions.locator('.lab-group').filter({ hasText: 'Training Lab' }).locator('.status-dot[data-status="online"]').waitFor();
      await page.locator('#snapshot-menu-btn').click();
      await page.locator('#snapshot-popover:visible .tb-pop-row').filter({ hasText: '训练评估loop1' }).locator('.tb-pop-main').click();
      assert.equal(await page.locator('.jld-pane:visible').count(), 3, 'snapshot restored 3 columns');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab').count(), 2, 'snapshot restored Column 1 stacked tabs');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="1"] .jld-tab').count(), 2, 'snapshot restored Column 2 stacked tabs');
      assert.equal(await page.locator('.jld-pane[data-jld-slot="2"] .jld-tab').count(), 2, 'snapshot restored Column 3 stacked tabs');

      // Reload page -> verify full multi-tab layout survives browser refresh without boot flash!
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#shell').waitFor();
      assert.equal(await page.locator('.jld-pane:visible').count(), 3);
      assert.equal(await page.locator('.jld-pane .jld-tab').count(), 6, 'all 6 stacked tabs restored across reload');

      // Now hover `终端 monitor` in Left Sidebar and click the Trash Can `🗑` (.session-trash) -> ACTUALLY kills remote terminal!
      const monitorRow = termRow('Eval GPU', 'monitor');
      await monitorRow.hover();
      await monitorRow.locator('.session-trash').click();
      await page.locator('#confirm-dialog[open]').waitFor();
      await page.locator('#confirm-submit').click();
      await page.locator('#confirm-dialog').waitFor({ state: 'hidden' });
      assert.deepEqual(fixture.terminalDeletes, ['eval:monitor'], 'sidebar trash can sends DELETE to kill remote terminal');
      assert.equal(await termBtn('Eval GPU', 'monitor').count(), 0, 'killed terminal removed from sidebar');
      assert.equal(await page.locator('.jld-pane .jld-tab').filter({ hasText: '终端 monitor' }).count(), 0, 'killed terminal tab also closed');

      // Test Fold (eye icon) -> folded terminal list + batch cleanup prompt/flow
      const trainingCleanGroup = sessions.locator('.lab-group').filter({ hasText: 'Training Lab' });
      await trainingCleanGroup.locator('.bg-term-toggle').click();
      const zombieRow = trainingCleanGroup.locator('.session-row[data-term-name="zombie-01"]');
      await zombieRow.waitFor();
      await zombieRow.hover();
      await zombieRow.locator('.session-fold').click();
      await trainingCleanGroup.locator('.folded-term-toggle').waitFor();
      assert.match(await trainingCleanGroup.locator('.folded-term-toggle').textContent(), /1 个折叠终端/);
      assert.match(await trainingCleanGroup.locator('.bg-term-toggle').textContent(), /1 个后台历史终端/);
      await trainingCleanGroup.locator('.folded-term-clean').click();
      await page.locator('#confirm-dialog[open]').waitFor();
      assert.match(await page.locator('#confirm-dialog').textContent(), /批量清理 1 个折叠终端/);
      await page.locator('#confirm-submit').click();
      await page.locator('#confirm-dialog').waitFor({ state: 'hidden' });
      await assert.doesNotReject(async () => {
        await trainingCleanGroup.locator('.folded-term-bar').waitFor({ state: 'detached' });
      });
      assert.deepEqual(fixture.terminalDeletes, ['eval:monitor', 'training:zombie-01'], 'folded terminal batch cleanup sends batch-delete request');

      // Test 1-click Batch Cleanup (`批量清理`) of background zombie terminals!
      await sessions.locator('.lab-group').filter({ hasText: 'Training Lab' }).locator('.bg-term-clean').click();
      await page.locator('#confirm-dialog[open]').waitFor();
      await page.locator('#confirm-submit').click();
      await page.locator('#confirm-dialog').waitFor({ state: 'hidden' });
      await assert.doesNotReject(async () => {
        await sessions.locator('.lab-group').filter({ hasText: 'Training Lab' }).locator('.bg-term-bar').waitFor({ state: 'detached' });
      });
      assert.deepEqual(fixture.terminalDeletes, ['eval:monitor', 'training:zombie-01', 'training:zombie-02'], 'batch-delete endpoint cleans all background zombie terminals');

      // 8. Files & Host Inspector Drawer + Native Full-URL+Token Link + Machine Drag Reorder + Dark Theme
      const nativeHref = await sessions.locator('.lab-group').filter({ hasText: 'Training Lab' }).locator('.open-native-link').getAttribute('href');
      assert.equal(nativeHref, '/api/v1/labs/training/native', 'sidebar external link uses /native full-URL+token redirect endpoint');

      await page.locator('#show-files').click();
      await page.locator('#inspector').waitFor();
      const trainRow = files.locator('.file-row', { hasText: 'train.py' });
      // Single click selects file row without opening; right-click opens flipped to bottom-left of cursor while keeping row highlighted; double-click opens file!
      await trainRow.click();
      assert.equal(await trainRow.evaluate(el => el.classList.contains('is-selected')), true, 'single click selects file row');
      assert.equal(await page.locator('iframe:visible[src*="viewer.html"]').count(), 0, 'single click does not open file viewer');
      const trainBox = await trainRow.boundingBox();
      const rcX = Math.round(trainBox.x + trainBox.width * 0.7);
      const rcY = Math.round(trainBox.y + trainBox.height / 2);
      await page.mouse.click(rcX, rcY, { button: 'right' });
      const ctxBox = await page.locator('#app-ctx-menu:visible').boundingBox();
      assert.ok(ctxBox && ctxBox.x + ctxBox.width <= rcX + 2, 'right-side file context menu flips to open bottom-left from cursor');
      assert.equal(await trainRow.evaluate(el => el.classList.contains('ctx-active')), true, 'right-clicked file row stays highlighted');
      await page.keyboard.press('Escape');
      await page.locator('#file-upload-input').setInputFiles({
        name: 'uploaded.yaml',
        mimeType: 'text/yaml',
        buffer: Buffer.from('hello: upload\n'),
      });
      await files.locator('.file-row', { hasText: 'uploaded.yaml' }).waitFor();
      assert.ok(
        fixture.fileUploads.some(u => u.id === 'training' && u.path === 'uploaded.yaml' && u.bytes === 14),
        'file upload input sends binary PUT to /files/upload and refreshes file list',
      );
      await trainRow.dblclick();
      const viewerFrame = page.frameLocator('iframe:visible[src*="viewer.html"]');
      await viewerFrame.getByText('train.py').waitFor();
      assert.equal(await viewerFrame.locator('#v-native').getAttribute('href'), '/api/v1/labs/training/native?path=train.py', 'viewer native link uses /native?path=... redirect');

      // Click `+` in Window 1 -> click `新建远端终端` -> pick a different machine (`Eval GPU`) from submenu -> creates terminal on `eval` and stacks in Window 1
      const beforeEvalPosts = fixture.terminalPosts.filter(id => id === 'eval').length;
      const beforeSlot0Tabs = await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab').count();
      await page.locator('.jld-pane[data-jld-slot="0"] .jld-tab-add').click();
      await page.locator('.jld-ctx-menu:not(.jld-ctx-submenu):visible').getByRole('menuitem', { name: /新建远端终端/ }).click();
      await page.locator('.jld-ctx-submenu:visible').getByRole('menuitem', { name: /Eval GPU/ }).click();
      await assert.doesNotReject(async () => {
        await page.waitForFunction(
          expected => document.querySelectorAll('.jld-pane[data-jld-slot="0"] .jld-tab').length === expected,
          beforeSlot0Tabs + 1,
        );
      });
      assert.equal(fixture.terminalPosts.filter(id => id === 'eval').length, beforeEvalPosts + 1, 'choosing Eval GPU in submenu creates terminal on eval machine');
      await sessions.locator('.machine-block[data-machine-id="atlas"] .lab-name').first().click();

      await page.locator('#show-host').click();
      await page.locator('#host-details').getByText('atlas.invalid', { exact: true }).waitFor();
      await page.locator('#host-details .gpu-health-section .gpu-mini-tile').first().waitFor();
      assert.equal(await page.locator('#host-details .gpu-open-link').getAttribute('href'), '/gpu-idle/atlas/', 'GPU health section links to machine dashboard');
      assert.equal(await page.locator('#host-details .gpu-thumb-chart-card svg').count(), 1, 'GPU health section renders utilization trend thumbnail SVG');
      assert.equal(await page.locator('#host-details .gpu-mini-tile').count(), 2, 'GPU health section renders GPU util/memory cards');
      await sessions.locator('.machine-block[data-machine-id="cpu"] .lab-name').first().click();
      await page.locator('#host-details .gpu-health-empty.is-cpu').waitFor();
      assert.equal(await page.locator('#host-details .gpu-health-section').innerText().then(t => t.includes('无GPU挂载')), true, 'CPU machine shows 无GPU挂载');
      await sessions.locator('.machine-block[data-machine-id="atlas"] .lab-name').first().click();
      await page.locator('#host-details .gpu-mini-tile').first().waitFor();

      // Test dragging `Eval GPU` machine block UP above `Build CPU` in the left sidebar!
      assert.deepEqual(
        await sessions.locator('.machine-block').evaluateAll(nodes => nodes.map(n => n.dataset.machineId)),
        ['atlas', 'cpu', 'eval'],
      );
      const evalBlock = sessions.locator('.machine-block[data-machine-id="eval"]');
      const cpuBlock = sessions.locator('.machine-block[data-machine-id="cpu"]');
      const listTop = (await sessions.boundingBox()).y;
      const evalOrigTop = (await evalBlock.boundingBox()).y - listTop;
      const evalHeadBox = await evalBlock.locator('.lab-name').first().boundingBox();
      const cpuHeadBox = await cpuBlock.locator('.lab-name').first().boundingBox();
      await page.mouse.move(evalHeadBox.x + 24, evalHeadBox.y + evalHeadBox.height / 2);
      await page.mouse.down();
      // Move 8px first to trigger drag start -> verify orange dropSlot spawns IN-PLACE at Eval GPU (never sweeping down from y=0 / Machine #1!)
      await page.mouse.move(evalHeadBox.x + 24, evalHeadBox.y + evalHeadBox.height / 2 - 8);
      await sessions.locator('.machine-drop-slot').waitFor();
      const initialSlotY = await sessions.locator('.machine-drop-slot').evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).m42);
      assert.ok(Math.abs(initialSlotY - evalOrigTop) <= 2, `dropSlot must spawn in-place at dragged machine (${evalOrigTop}px), got ${initialSlotY}px`);
      assert.equal(await sessions.locator('.machine-drop-badge').textContent(), '第 3 位');

      await page.mouse.move(cpuHeadBox.x + 24, cpuHeadBox.y + 2, { steps: 10 });
      assert.equal(await sessions.locator('.machine-drop-badge').textContent(), '第 2 位', 'live orange landing slot indicates target machine rank');
      const cpuSlideTransform = await cpuBlock.evaluate(el => el.style.transform);
      assert.match(cpuSlideTransform, /translate3d\(0px,\s*[1-9]\d*(?:\.\d+)?px,\s*0px\)/, 'Build CPU smoothly slides down to make room');
      await page.mouse.up();

      assert.deepEqual(
        await sessions.locator('.machine-block').evaluateAll(nodes => nodes.map(n => n.dataset.machineId)),
        ['atlas', 'eval', 'cpu'],
        'machine order updated in sidebar after drop',
      );
      await page.waitForTimeout(100);
      assert.deepEqual(fixture.machineOrders, [['atlas', 'eval', 'cpu']], 'PUT /api/v1/machines/order persisted new order');

      // Test dragging a terminal vertically in `Training Lab` to reorder, then collapsing & re-expanding to verify fixed order!
      const trainingGroupForOrder = sessions.locator('.lab-group').filter({ hasText: 'Training Lab' });
      const beforeTermOrder = await trainingGroupForOrder.locator('.session-row').evaluateAll(nodes => nodes.map(n => n.dataset.termName));
      assert.ok(beforeTermOrder.length >= 3, `expected >= 3 terminals in Training Lab, got ${beforeTermOrder}`);
      const lastTermName = beforeTermOrder[beforeTermOrder.length - 1];
      const firstTermName = beforeTermOrder[0];
      const lastTermRow = trainingGroupForOrder.locator(`.session-row[data-term-name="${lastTermName}"]`);
      const firstTermRow = trainingGroupForOrder.locator(`.session-row[data-term-name="${firstTermName}"]`);
      const lastBox = await lastTermRow.locator('.term-grip').boundingBox();
      const firstBox = await firstTermRow.boundingBox();
      await page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y - 10);
      await trainingGroupForOrder.locator('.term-drop-slot').waitFor();
      await page.mouse.move(firstBox.x + 20, firstBox.y + 2, { steps: 10 });
      await page.mouse.up();

      const expectedTermOrder = [lastTermName, ...beforeTermOrder.slice(0, -1)];
      assert.deepEqual(
        await trainingGroupForOrder.locator('.session-row').evaluateAll(nodes => nodes.map(n => n.dataset.termName)),
        expectedTermOrder,
        'terminal order updated in sidebar after vertical drag',
      );
      await page.waitForTimeout(100);
      assert.ok(
        fixture.terminalOrders.some(o => o.lab_id === 'training' && JSON.stringify(o.names.slice(0, expectedTermOrder.length)) === JSON.stringify(expectedTermOrder)),
        'PUT /api/v1/labs/training/terminals/order persisted new terminal order',
      );

      // Collapse Training Lab and expand it again (triggers fetchTerminals) -> order MUST stay identical!
      await trainingGroupForOrder.locator('.caret').click();
      await page.waitForTimeout(50);
      assert.equal(await trainingGroupForOrder.locator('.session-row').count(), 0, 'Training Lab collapsed');
      await trainingGroupForOrder.locator('.caret').click();
      await trainingGroupForOrder.locator(`.session-row[data-term-name="${lastTermName}"]`).waitFor();
      await page.waitForTimeout(120);
      assert.deepEqual(
        await trainingGroupForOrder.locator('.session-row').evaluateAll(nodes => nodes.map(n => n.dataset.termName)),
        expectedTermOrder,
        'terminal order stays fixed after collapsing and reopening machine',
      );

      await page.locator('#theme-toggle').click();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
      await screenshot('04-dark-theme-workbench');

      // Test renaming a terminal directly via the Rename icon (.session-rename) next to Delete (.session-trash) on sidebar row!
      const row1 = termRow('Training Lab', '1');
      await row1.hover();
      await row1.locator('.session-rename').click();
      await page.locator('#alias-dialog[open]').waitFor();
      await page.locator('#alias-form input[name="display_name"]').fill('主控训练');
      await page.locator('#alias-form button[type="submit"]').click();
      await page.locator('#alias-dialog').waitFor({ state: 'hidden' });
      assert.notEqual(await page.locator('#alias-form button[type="submit"]').textContent(), '执行中…', 'dialog submit label resets after closing');
      await page.waitForTimeout(350); // let debounced /api/v1/workspace sync finish
      await page.close();

      // Open a brand-new tab (fresh sessionStorage!) -> must restore renamed terminal AND live window layout!
      const newTab = await context.newPage();
      newTab.setDefaultTimeout(8000);
      newTab.on('pageerror', error => errors.push(`newTab: ${error.message}`));
      await newTab.goto(origin);
      await newTab.locator('#shell').waitFor();
      await newTab.locator('#session-list').getByText('主控训练').waitFor();
      assert.deepEqual(
        await newTab.locator('#session-list .machine-block').evaluateAll(nodes => nodes.map(n => n.dataset.machineId)),
        ['atlas', 'eval', 'cpu'],
        'persisted custom machine order restored in brand-new tab',
      );
      assert.deepEqual(
        await newTab.locator('#session-list .lab-group').filter({ hasText: 'Training Lab' }).locator('.session-row').evaluateAll(nodes => nodes.map(n => n.dataset.termName)),
        expectedTermOrder,
        'persisted custom terminal order restored in brand-new tab',
      );
      assert.ok(await newTab.locator('.jld-pane:visible').count() >= 3, 'brand-new tab after closing previous tab restores live multi-window layout');
      // Open top-right "机器" drawer (#show-host) if not already open and verify bottom 1/4 Configure Sync matrix, one-click drop latest to mailbox, broadcast & green bounce install animation!
      if (await newTab.locator('#host-board').isHidden()) {
        await newTab.locator('#show-host').click();
      }
      await newTab.locator('#host-board:visible').waitFor();
      await newTab.locator('#cfg-matrix .cfg-tile').first().waitFor();
      assert.equal(await newTab.locator('#cfg-matrix .cfg-tile[data-state="latest"]').count(), 1, 'configure matrix shows latest machine green');
      assert.ok(await newTab.locator('#cfg-matrix .cfg-tile[data-state="old"]').count() >= 1, 'configure matrix marks outdated machines old');
      assert.equal(await newTab.locator('#cfg-wget').isDisabled(), true, 'wget stays disabled while configure versions differ');
      assert.equal(await newTab.locator('#cfg-wget').getAttribute('title'), '需要同步最新', 'disabled wget explains it needs latest sync');
      await newTab.locator('#cfg-drop-latest').click();
      assert.equal(await newTab.locator('#cfg-mailbox-ready').isVisible(), true, 'one-click drop-latest stages source machine in mailbox');
      await newTab.locator('#cfg-send-all').click();
      await newTab.locator('#cfg-matrix .cfg-tile.cfg-just-installed').first().waitFor({ timeout: 5000 });
      assert.equal(await newTab.locator('#cfg-matrix .cfg-tile[data-state="old"]').count(), 0, 'all machines turn latest after broadcast install');
      assert.equal(await newTab.locator('#cfg-wget').isDisabled(), false, 'wget becomes available once all machines are latest');
      await newTab.locator('#close-inspector-host').click();
      // Resize that same 3-column desktop workspace to a 390x844 phone viewport ->
      // verify `#layout` split switcher hides, `桌面快照` & `新建桌面` remain usable, and all 3 windows flow in a single-column vertical waterfall without mutating `cols-3`!
      await newTab.setViewportSize({ width: 390, height: 844 });
      await newTab.waitForTimeout(80);
      assert.equal(await newTab.locator('#layout').count(), 0, 'top split-layout switcher is removed');
      assert.equal(await newTab.locator('#snapshot-menu-btn').isVisible(), true, 'mobile keeps 桌面快照 dropdown');
      assert.equal(await newTab.locator('#desktop-menu-btn').isVisible(), true, 'mobile keeps 新建桌面 dropdown');
      assert.equal(await newTab.locator('.jld-dock[data-mobile-waterfall]').count(), 1, 'multi-window workspace activates single-column mobile waterfall');
      const [mw0, mw1, mw2] = await Promise.all([0, 1, 2].map(i => newTab.locator(`.jld-pane[data-jld-slot="${i}"]`).boundingBox()));
      assert.ok(mw0.width >= 350 && Math.abs(mw0.x - mw1.x) <= 1 && Math.abs(mw1.x - mw2.x) <= 1, 'all mobile waterfall windows share a single full-width column');
      assert.ok(mw1.y >= mw0.y + mw0.height && mw2.y >= mw1.y + mw1.height, 'mobile waterfall stacks windows vertically downward');
      const scrollStats = await newTab.locator('.jld-dock').evaluate(el => {
        el.scrollTop = 320;
        return { sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop, layout: el.dataset.layout };
      });
      assert.ok(scrollStats.sh > scrollStats.ch + 200 && scrollStats.st > 200, 'mobile waterfall scrolls downward smoothly');
      assert.equal(scrollStats.layout, 'left-2-right-1', 'mobile waterfall preserves underlying desktop layout untouched');
      await newTab.close();

      // 9. Mobile Viewport (390x844): Zero Horizontal Overflow + Bottom Nav + Uncovered Sidebar Footer + All-Tabs Button + Virtual Keypad
      const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block', locale: 'zh-CN' });
      const mobileFixture = await installFixtures(mobileContext);
      const mobilePage = await mobileContext.newPage();
      mobilePage.setDefaultTimeout(8000);
      mobilePage.on('pageerror', error => errors.push(`mobile: ${error.message}`));
      await mobilePage.goto(origin);
      await mobilePage.locator('#shell').waitFor();
      const overflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `mobile horizontal overflow: ${overflow}px`);
      await mobilePage.locator('#mobile-nav button[data-mobile-tab="sessions"]').click();
      const [settingsBox, navBox] = await Promise.all([
        mobilePage.locator('#settings-btn').boundingBox(),
        mobilePage.locator('#mobile-nav').boundingBox(),
      ]);
      assert.ok(settingsBox && navBox && settingsBox.y + settingsBox.height <= navBox.y + 2, 'mobile sidebar footer settings button sits cleanly above #mobile-nav');
      await mobilePage.locator('#session-list').getByRole('button', { name: /打开.*终端 1$/ }).click();
      // Stack a 2nd tab (`终端 3`) on mobile and switch back to `终端 1` via the far-left square All-Tabs dropdown button!
      await mobilePage.locator('#mobile-nav button[data-mobile-tab="sessions"]').click();
      await mobilePage.locator('#session-list').getByRole('button', { name: /打开.*终端 3$/ }).click();
      await mobilePage.locator('.jld-pane[data-jld-slot="0"] .jld-tabs-menu-btn').click();
      assert.equal(await mobilePage.locator('.jld-ctx-menu:visible .jld-tab-menu-row').count(), 2, 'mobile far-left square button lists both stacked tabs');
      await mobilePage.locator('.jld-ctx-menu:visible .jld-tab-menu-row').filter({ hasText: '终端 1' }).locator('.jld-tab-menu-main').click();
      const termWidget = mobilePage.locator('.jld-direct-term:visible .jlt-widget');
      await termWidget.getByText('已连接', { exact: true }).waitFor();
      await termWidget.locator('.keypad:visible').waitFor();
      await mobilePage.waitForTimeout(120);
      // Verify mobile defaults LOCKED (never shrinks desktop PTY), fit-to-pane icon deleted completely,
      // 2-finger pinch proportionally zooms canvas without sending set_size, and 450ms long-press selects & copies!
      assert.equal(await termWidget.locator('.hud-mode-btn').count(), 0, 'mobile removes redundant fit/original mode toggle button');
      assert.equal(await termWidget.locator('button[aria-label="适应当前窗格尺寸"]').count(), 0, 'fit-to-pane icon deleted from HUD');
      assert.equal(await termWidget.locator('button[aria-label="锁定远端终端尺寸"]').getAttribute('aria-pressed'), 'true', 'mobile defaults to sizeLocked=true');
      const mobileState = await termWidget.locator('.jlt-host').evaluate(el => ({
        lockedViewport: el.classList.contains('is-mobile-viewport'),
        font: Number(el.dataset.mobileFont || '0'),
        w: el.querySelector('.xterm')?.offsetWidth || 0,
        h: el.querySelector('.xterm')?.offsetHeight || 0,
      }));
      assert.equal(mobileState.lockedViewport, true, 'mobile uses locked proportional PTY canvas');
      assert.ok(mobileState.font >= 7 && mobileState.font <= 13, `mobile auto-fits crisp initial font (${mobileState.font}px)`);
      assert.ok(await termWidget.locator('.xterm-screen canvas').count() > 0, 'CanvasAddon renderer is active on terminal');
      const dispatchPinch = (startHalf, endHalf) => termWidget.locator('.jlt-host').evaluate((el, [a, b]) => {
        const mkTouch = (id, x, y) => new Touch({ identifier: id, target: el, clientX: x, clientY: y, pageX: x, pageY: y });
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const t0 = mkTouch(1, cx - a, cy);
        const t1 = mkTouch(2, cx + a, cy);
        el.dispatchEvent(new TouchEvent('touchstart', { touches: [t0, t1], targetTouches: [t0, t1], changedTouches: [t0, t1], bubbles: true, cancelable: true }));
        const m0 = mkTouch(1, cx - b, cy);
        const m1 = mkTouch(2, cx + b, cy);
        el.dispatchEvent(new TouchEvent('touchmove', { touches: [m0, m1], targetTouches: [m0, m1], changedTouches: [m0, m1], bubbles: true, cancelable: true }));
        const previewTransform = el.querySelector('.xterm')?.style.transform || '';
        el.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [m0, m1], bubbles: true, cancelable: true }));
        return {
          previewTransform,
          finalTransform: el.querySelector('.xterm')?.style.transform || '',
          font: Number(el.dataset.mobileFont || '0'),
          w: el.querySelector('.xterm')?.offsetWidth || 0,
          h: el.querySelector('.xterm')?.offsetHeight || 0,
        };
      }, [startHalf, endHalf]);
      const zoomedIn = await dispatchPinch(30, 55);
      assert.ok(zoomedIn.previewTransform.includes('scale('), 'pinch-move uses GPU transform preview without reflow');
      assert.equal(zoomedIn.finalTransform, '', 'pinch-end clears GPU transform cleanly before crisp Canvas commit');
      assert.ok(zoomedIn.font > mobileState.font && zoomedIn.w > mobileState.w && zoomedIn.h > mobileState.h, '2-finger pinch-out proportionally enlarges terminal width and height');
      const zoomedOut = await dispatchPinch(55, 30);
      assert.equal(zoomedOut.finalTransform, '', 'pinch-in end clears GPU transform cleanly');
      assert.ok(zoomedOut.font < zoomedIn.font && zoomedOut.w < zoomedIn.w, '2-finger pinch-in proportionally shrinks terminal back');

      // Verify tap never copies, and 500ms stationary long-press opens a clean OS-native selectable text overlay!
      assert.equal(await termWidget.locator('button[aria-label="一键跳到最下方"]').isVisible(), true, 'jump-to-bottom button visible in HUD');
      await termWidget.locator('.xterm-screen').click();
      assert.notEqual(await termWidget.locator('.jlt-status').textContent(), '已复制', 'simple tap on mobile never triggers copy');
      assert.equal(await termWidget.locator('.term-select-overlay').isHidden(), true, 'simple tap never opens selection overlay');
      await termWidget.locator('.xterm-screen').evaluate(async el => {
        const r = el.getBoundingClientRect();
        const x = r.left + 24;
        const y = r.top + 8;
        const t = new Touch({ identifier: 9, target: el, clientX: x, clientY: y, pageX: x, pageY: y });
        el.dispatchEvent(new TouchEvent('touchstart', { touches: [t], targetTouches: [t], changedTouches: [t], bubbles: true, cancelable: true }));
        await new Promise(res => setTimeout(res, 560));
        el.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [t], bubbles: true, cancelable: true }));
      });
      assert.equal(await termWidget.locator('.term-select-overlay').isVisible(), true, '500ms long-press opens clean native-selection text overlay');
      const nativeSelStyle = await termWidget.locator('.term-select-body').evaluate(el => getComputedStyle(el).userSelect);
      assert.equal(nativeSelStyle, 'text', 'overlay text body allows clean OS-native text selection');
      await termWidget.locator('.term-select-done').click();
      assert.equal(await termWidget.locator('.term-select-overlay').isHidden(), true, 'done button closes selection overlay cleanly');

      assert.equal(await termWidget.locator('button[data-seq="PGUP"]').count(), 0, 'PgUp must not send raw PGUP PTY sequence');
      assert.equal(await termWidget.locator('button[data-seq="PGDN"]').count(), 0, 'PgDn must not send raw PGDN PTY sequence');
      const pgUpBtn = termWidget.locator('button[data-scroll="up"]');
      const pgDnBtn = termWidget.locator('button[data-scroll="down"]');
      assert.equal(await pgUpBtn.isVisible(), true, 'smooth PgUp button visible in mobile keypad');
      assert.equal(await pgDnBtn.isVisible(), true, 'smooth PgDn button visible in mobile keypad');
      await pgUpBtn.dispatchEvent('pointerdown', { pointerId: 11, pointerType: 'touch', button: 0, isPrimary: true });
      await mobilePage.waitForTimeout(220);
      assert.equal(await pgUpBtn.evaluate(el => el.classList.contains('is-scrolling')), true, 'PgUp enters active scrolling state while held');
      await pgUpBtn.dispatchEvent('pointerup', { pointerId: 11, pointerType: 'touch', button: 0, isPrimary: true });
      assert.equal(await pgUpBtn.evaluate(el => el.classList.contains('is-scrolling')), false, 'PgUp stops immediately on release');
      await pgDnBtn.dispatchEvent('pointerdown', { pointerId: 12, pointerType: 'touch', button: 0, isPrimary: true });
      await mobilePage.waitForTimeout(160);
      await pgDnBtn.dispatchEvent('pointerup', { pointerId: 12, pointerType: 'touch', button: 0, isPrimary: true });
      assert.equal(mobileFixture.terminalInputs.some(s => s.includes('\x1b[5~') || s.includes('\x1b[6~')), false, 'smooth PgUp/PgDn must not send raw escape sequences');
      await termWidget.locator('button[data-seq="ESC"]').click();
      await termWidget.locator('button[data-seq="UP"]').click();
      await termWidget.locator('button[data-seq="TMUX_DETACH"]').click();
      await mobilePage.waitForTimeout(80);
      await termWidget.locator('.vkey', { hasText: /^ALT$/ }).click();
      await termWidget.locator('.jlt-quick-input').fill('m');
      await termWidget.locator('.quick-send').click();
      await termWidget.locator('.jlt-quick-input').fill('nvidia-smi');
      await termWidget.locator('.quick-send').click();
      assert.ok(mobileFixture.terminalInputs.includes('\x1b'), 'mobile keypad sent ESC');
      assert.ok(mobileFixture.terminalInputs.includes('\x1b[A'), 'mobile keypad sent UP arrow');
      assert.ok(mobileFixture.terminalInputs.includes('\x01') && mobileFixture.terminalInputs.includes('d'), 'mobile keypad ^A d sent Ctrl+A then d');
      assert.ok(mobileFixture.terminalInputs.includes('\x1bm'), 'mobile keypad ALT + m sent ESC-m');
      assert.ok(mobileFixture.terminalInputs.includes('nvidia-smi\r'), 'mobile quick input sent command');
      assert.deepEqual(mobileFixture.terminalSizes, [], 'mobile locked by default + pinch zoom never sends set_size to remote PTY');
      await mobilePage.screenshot({ path: path.join(screenshots, '05-mobile-terminal.png') });
      await mobileContext.close();

      // 10. Mobile WebView (e.g. restricted in-app WebView / HTTP-only micro-proxy where WebSocket upgrade is blocked) ->
      // Automatically falls back to HTTP Long-Polling + serialized POST ("已连接 (HTTP)")!
      const httpFallbackContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block', locale: 'zh-CN' });
      const httpFixture = await installFixtures(httpFallbackContext);
      httpFixture.control.blockWebSocket = true;
      const httpPage = await httpFallbackContext.newPage();
      httpPage.setDefaultTimeout(8000);
      httpPage.on('pageerror', error => errors.push(`httpFallback: ${error.message}`));
      await httpPage.goto(origin);
      await httpPage.locator('#shell').waitFor();
      await httpPage.locator('#mobile-nav button[data-mobile-tab="sessions"]').click();
      await httpPage.locator('#session-list').getByRole('button', { name: /打开.*终端 1$/ }).click();
      const httpWidget = httpPage.locator('.jld-direct-term:visible .jlt-widget');
      await httpWidget.getByText('已连接 (HTTP)', { exact: true }).waitFor();
      await httpWidget.locator('button[data-seq="ESC"]').click();
      await httpWidget.locator('.jlt-quick-input').fill('nvidia-smi');
      await httpWidget.locator('.quick-send').click();
      await httpPage.waitForTimeout(150);
      assert.ok(httpFixture.terminalInputs.includes('\x1b'), 'HTTP fallback relayed ESC key');
      assert.ok(httpFixture.terminalInputs.includes('nvidia-smi\r'), 'HTTP fallback relayed quick-input command');
      // Open a 2nd tab under HTTP fallback, verify it connects cleanly while hidden tab pauses its poll, then switch back to tab 1!
      await httpPage.locator('#mobile-nav button[data-mobile-tab="sessions"]').click();
      await httpPage.locator('#session-list').getByRole('button', { name: /打开.*终端 3$/ }).click();
      await httpPage.locator('.jld-direct-term:visible .jlt-widget').getByText('已连接 (HTTP)', { exact: true }).waitFor();
      await httpPage.locator('.jld-pane[data-jld-slot="0"] .jld-tabs-menu-btn').click();
      await httpPage.locator('.jld-ctx-menu:visible .jld-tab-menu-row').filter({ hasText: '终端 1' }).locator('.jld-tab-menu-main').click();
      await httpPage.locator('.jld-direct-term:visible .jlt-widget').getByText('已连接 (HTTP)', { exact: true }).waitFor();
      assert.deepEqual(httpFixture.terminalSizes, [], 'HTTP fallback mobile viewport is locked by default and never sends set_size');
      assert.deepEqual(httpFixture.unexpected, []);
      await httpFallbackContext.close();

      assert.deepEqual(fixture.unexpected, []);
      assert.deepEqual(mobileFixture.unexpected, []);
      assert.deepEqual(errors, []);
      console.log(`PASS Chromium ${browser.version()}: Codex sidebar, add-machine, auto-tiling rounded windows, left-1-right-3, Edge multi-tab stacking & cross-window tab drag, preset save/restore, tab-close vs sidebar-trash-kill, dark theme, mobile keypad.\nScreenshots: ${screenshots}`);
    } catch (error) {
      await screenshot('failure').catch(() => {});
      console.error('Failure preview:', screenshots, '\nUnexpected requests:', fixture.unexpected, '\nPage errors:', errors);
      throw error;
    }
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

<div align="center">

# JLabX (JLX)

**A unified multi-machine JupyterLab control plane and split-pane terminal workspace for desktop and mobile.**

[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115%2B-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![xterm.js](https://img.shields.io/badge/Terminal-xterm.js-181717)](https://xtermjs.org/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPLv3-blue.svg)](./LICENSE)

**English** · [简体中文](./README_zh.md)

</div>

---

## Why JLabX?

If you work across multiple GPU nodes or remote machines running JupyterLab, you end up juggling scattered browser tabs, losing track of which terminal runs which job, fighting broken WebSockets on mobile, and accidentally squashing desktop `tmux` sessions every time you check logs from your phone.

**JLabX (JLX)** sits lightly in front of your existing JupyterLab servers—**without replacing or modifying Jupyter Server**—giving you one fast, cohesive workspace for terminals, files, and host telemetry across every machine.

```mermaid
flowchart LR
    Browser["Desktop / Mobile Browser<br/>Split-Pane Dock · xterm.js · Touch Keypad"]
    JLX["JLabX (JLX) Control Plane<br/>FastAPI · Encrypted Token Vault · SQLite<br/>WS Proxy & History Replay Compaction"]
    HostA["Host A<br/>Native JupyterLab"]
    HostB["Host B<br/>Native JupyterLab"]
    HostC["Host C<br/>Native JupyterLab"]

    Browser <-->|"WebSocket / HTTP Fallback"| JLX
    JLX <-->|"Authenticated Proxy"| HostA
    JLX <-->|"Authenticated Proxy"| HostB
    JLX <-->|"Authenticated Proxy"| HostC
```

---

## Highlights

### Unified Multi-Host Terminal Dock
- **Single sidebar for every machine**: Auto-discovers hosts, hardware specs (nodes & GPUs), and active terminals across all registered JupyterLab instances. Stale background terminals can be folded or batch-cleaned without cluttering your active list.
- **Free drag-to-split tiling & Edge-style tab stacking**: Drag tabs onto any pane edge to split (`cols-2`, `rows-2`, `left-2-right-1`, `left-1-right-2`, `quad`, up to 6 panes), resize dividers smoothly, stack multiple terminals inside one window, drag tabs across panes, or maximize a pane (`Alt+M`).
- **Workspace presets & cross-device state**: Save multi-machine layouts and tab groups as named presets; folded lists, clickable orange terminal marks, and scrollback preferences sync across desktop and mobile via SQLite.
- **Clear UI-close vs. process-kill boundary**: Closing a tab (`×`) only detaches the view—your remote training jobs keep running safely. Explicitly destroying a remote terminal requires clicking the sidebar trash icon (`🗑`) with confirmation.

### Fast, `tmux`-Friendly Terminal Engine
- **Smart history replay compaction**: On initial connect/refresh, JLX trims dead history before full screen clears, aligns replay length to your configured browser `scrollback` (5,000–20,000 lines), collapses overwritten in-place spinner frames, and serializes UTF-8 cleanly—while passing all live output through untouched.
- **Zero-jitter resize handling**: Deduplicates `set_size` by `rows × cols` and defers resize sync until split-divider drags finish, preventing unnecessary `SIGWINCH` redraws.
- **Native `tmux` & clipboard ergonomics**: Supports mouse-wheel scrolling in `tmux`, `Shift`/`Alt` drag local selection with copy-on-select, OSC 52 clipboard copy, and one-click jump-to-bottom (including exiting `tmux` copy-mode).

### First-Class Mobile & Restricted-Network UX
- **PTY-safe mobile viewing**: Mobile defaults to size-locked viewing with pinch-to-zoom and pan so checking logs on your phone never shrinks your desktop `tmux` or CLI layout.
- **Built-in virtual keypad**: Quick command input box + essential control keys (`ESC`, `TAB`, `CTRL`, `ALT`, `^C`, `^D`, `^L`, `^A d`, arrows, `Home`/`End`) plus **smooth press-and-hold accelerating `PgUp` / `PgDn`** (ramps smoothly from slow to steady cruising speed, stops instantly on release).
- **Automatic HTTP long-poll fallback**: Behind mobile WebViews or strict proxies that block WebSocket upgrades, terminals seamlessly fall back to serialized HTTP transport.

### Files, Inspector & Native Lab Access
- **Right-hand inspector drawer**: Browse remote files, open lightweight code/notebook previews, inspect host hardware and optional `gpu_idle` metrics, or jump straight to the full native JupyterLab workspace (`↗`) through JLX's same-origin proxy—without ever exposing upstream tokens to the browser.

---

## Quick Start

### Requirements
- Python **3.10+** and [`uv`](https://docs.astral.sh/uv/) (recommended)
- One or more existing JupyterLab instances (token URLs)

### 1. Run Locally (Loopback Only)

```bash
git clone https://github.com/Xuan-World/JLabX.git
cd JLabX
uv sync --frozen --no-install-project
PYTHONPATH=src .venv/bin/python -m jlab_manager
```

Open `http://127.0.0.1:8765/` and paste your JupyterLab URL (including token) in the **Add Machine** dialog. JLX encrypts and stores the token locally on the server—upstream tokens never appear in browser URLs, localStorage, or API responses.

### 2. Run on a Shared Host / Trusted LAN (Desktop + Mobile)

```bash
uv run jlab-manager --host 0.0.0.0 --port 8660
```

Then open `http://<host-ip>:8660/` from your laptop or phone.

> [!WARNING]
> Binding `0.0.0.0` without gateway authentication allows anyone who can reach that port to access registered JupyterLab instances. Only use direct LAN mode inside a trusted private network or VPN; place an authenticating reverse proxy in front when exposing across untrusted networks.

---

## Configuration

All optional settings are configured via environment variables:

| Variable | Description |
| :--- | :--- |
| `JLAB_MANAGER_DATA_DIR` | Directory for SQLite state and encrypted `secret.key` (default: `~/.local/share/jlab-manager`). |
| `JLAB_MANAGER_TRUSTED_LAB_BASES` | Whitespace-separated list of normalized JupyterLab API base URLs allowed for same-origin `/jupyter/{lab_id}/` embedding. Set to `none` to disable same-origin proxying. Defaults to trusting explicitly registered labs. |
| `JLAB_MANAGER_PUBLIC_ORIGIN` | Public origin URL when running behind TLS or an authenticating reverse proxy. |
| `JLAB_MANAGER_ALLOWED_CLIENT_IPS` | Space-separated exact client IP allowlist (requires `--ssl-certfile` / `--ssl-keyfile` and `JLAB_MANAGER_PUBLIC_ORIGIN`). |
| `JLAB_MANAGER_PROXY_SECRET` | Shared secret verified via `X-JLab-Manager-Proxy-Key` when running behind an authenticating gateway on loopback. |
| `JLAB_MANAGER_CONFIGURE_BOS_URI` | Optional object-storage URI (`bos://bucket/path/configure.tar`) to enable multi-machine environment sync. |
| `JLAB_MANAGER_BOS_BACKUP_PREFIX` | Optional object-storage prefix (`bos://bucket/path/backup`) used by `scripts/backup_bos.py` for online SQLite hot backups. |
| `JLAB_MANAGER_HOSTFILE_PATHS` | Optional colon-separated extra hostfile paths for multi-node cluster count detection. |

---

## Security Model

- **Encrypted credential vault**: Upstream Jupyter tokens are encrypted at rest with a local key (`secret.key`), never echoed back to the browser, and automatically redacted from terminal frames if accidentally printed.
- **Same-origin write & WebSocket protection**: Every mutating API call and WebSocket handshake enforces same-origin `Origin` checks and rejects query-string WebSocket URLs. Forwarded headers are ignored unless explicitly configured in gateway mode.
- **Same-origin Lab proxy notice**: `/jupyter/{lab_id}/` shares the browser origin with JLabX by design—only register trusted JupyterLab instances.

---

## Development & Testing

```bash
# Backend unit tests
PYTHONPATH=src .venv/bin/python -m unittest discover -s tests

# Isolated Chromium end-to-end smoke suite (uses local mock fixtures; never touches live hosts)
PLAYWRIGHT_CORE=/path/to/playwright-core CHROMIUM_PATH=/path/to/chrome node smoke.cjs
```

---

## License

Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](./LICENSE) for details.

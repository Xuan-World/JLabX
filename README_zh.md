<div align="center">

# JLabX (JLX)

**面向多机、多实例 JupyterLab 的统一终端与分屏工作台（支持桌面端与移动端）**

[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115%2B-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![xterm.js](https://img.shields.io/badge/Terminal-xterm.js-181717)](https://xtermjs.org/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPLv3-blue.svg)](./LICENSE)

[English](./README.md) · **简体中文**

</div>

---

## 为什么做 JLabX？

当你同时在多台 GPU 节点或远端机器上使用 JupyterLab 时，常常会遇到这些痛点：浏览器里散落十几个标签页找不到终端、手机端看日志断连或把桌面 `tmux` 压变形、切回窗口时疯狂重绘、不同机器间的终端布局难以保存和复用。

**JLabX (JLX)** 是架在现有 JupyterLab 之上的轻量控制面与可视化工作台——**不替代也不修改任何机器上的 Jupyter Server**，只需粘贴已有 JupyterLab 链接，即可在一个页面里统一管理所有机器的终端、文件与硬件状态。

```mermaid
flowchart LR
    Browser["桌面端 / 移动端浏览器<br/>自由分屏 Dock · xterm.js · 虚拟键盘"]
    JLX["JLabX (JLX) 控制面<br/>FastAPI · 凭据加密库 · SQLite<br/>WS 代理与历史回放压缩"]
    HostA["机器 A<br/>原生 JupyterLab"]
    HostB["机器 B<br/>原生 JupyterLab"]
    HostC["机器 C<br/>原生 JupyterLab"]

    Browser <-->|"WebSocket / HTTP 自动降级"| JLX
    JLX <-->|"服务端鉴权代理"| HostA
    JLX <-->|"服务端鉴权代理"| HostB
    JLX <-->|"服务端鉴权代理"| HostC
```

---

## 核心特性

### 统一多机分屏工作台
- **单栏汇聚全部机器与活跃终端**：自动识别各 JupyterLab 实例的活跃终端与硬件规格（节点数 / GPU 数），支持折叠陈旧终端、一键批量清理，以及点击终端图标单独点亮橙色标记（跨设备 SQLite 同步）。
- **自由拖拽分屏 + 类浏览器多标签叠放**：拖动任意标签到窗口边缘即可自由拆分（支持左右双窗、上下双窗、左上下 2 · 右 1、四宫格、最多 6 窗），分割线丝滑调节比例；同一窗口内支持多标签毫秒级切换、跨窗拖放与单窗放大（`Alt+M`）。
- **跨机预设布局保存与复原**：将跨多台机器的窗口、叠放标签页与分屏比例保存为命名预设，随时一键还原。
- **清晰的「关视图」与「杀进程」边界**：标签页上的 `×` 仅关闭前端视图，远端训练任务继续在后台运行；真正销毁远端终端进程需点击侧边栏垃圾桶图标（`🗑`）并二次确认。

### 高性能、`tmux` 友好的终端体验
- **历史回放包智能压缩**：建连或刷新页面时，服务端自动裁剪全清屏前的死历史、按浏览器配置的 `scrollback`（5,000–20,000 行）对齐行数、无损折叠原地刷新的 spinner 动画帧并直出 UTF-8；建连后的全部实时输出原样透传。
- **防抖与按行列判重**：按 `rows × cols` 过滤无意义的 `set_size`，并在拖拽分割线松手后一次性同步尺寸，避免触发多余的 `SIGWINCH` 重绘。
- **`tmux` 与剪贴板体验优化**：支持 `tmux` 鼠标滚轮翻页、`Shift`/`Alt` 拖动本地选区自动复制、OSC 52 远端剪贴板同步，以及一键跳至最底端（含自动退出 `tmux` copy-mode）。

### 移动端与受限网络深度适配
- **默认锁宽保护远端 PTY**：手机端默认锁定远端尺寸并支持双指缩放与平移，随时在手机上看日志绝不压矮电脑上的 `tmux` 布局。
- **内置终端虚拟快捷键盘**：集成命令输入框、常用控制键（`ESC`、`TAB`、`CTRL`、`ALT`、`^C`、`^D`、`^L`、`^A d`、方向键、`Home`/`End`），以及**按住由慢渐快、松手即停的平滑 `PgUp` / `PgDn` 滚动键**。
- **WebSocket 不可用时自动 HTTP 降级**：在屏蔽 WebSocket 升级的移动端 WebView 或受限网关下，自动切换至串行化 HTTP 长轮询通道。

### 文件抽屉、主机监控与原生 Lab 直达
- **右侧可折叠抽屉**：快速浏览远端文件、轻量预览代码与 `.ipynb`，查看主机硬件及可选 `gpu_idle` 监控状态；点击 `↗` 可通过同源代理在新标签页直接打开完整原生 JupyterLab，且绝不向浏览器暴露上游 Token。

---

## 快速开始

### 环境要求
- Python **3.10+** 与 [`uv`](https://docs.astral.sh/uv/)（推荐）
- 一台或多台已运行的原生 JupyterLab 实例

### 1. 本机回环模式启动

```bash
git clone https://github.com/Xuan-World/JLabX.git
cd JLabX
uv sync --frozen --no-install-project
PYTHONPATH=src .venv/bin/python -m jlab_manager
```

在浏览器打开 `http://127.0.0.1:8765/`，在「添加机器」表单中粘贴带 Token 的完整 JupyterLab 地址即可。控制面会解析并加密保存 Token，后续浏览器地址栏、存储与 API 响应中均不再出现上游 Token。

### 2. 可信内网直连启动（电脑 + 手机同时访问）

```bash
uv run jlab-manager --host 0.0.0.0 --port 8660
```

在电脑或手机浏览器中打开 `http://<主节点地址>:8660/` 即可直接使用。

> [!WARNING]
> 直接监听 `0.0.0.0` 时默认不开启 JLabX 独立登录密码：任何能访问该端口的人都可以通过已登记的 Lab 凭据读写文件与操作终端。请仅在可信内网或 VPN 中使用；若需跨公网暴露，请在前面加一层带认证的反向代理网关。

---

## 环境变量配置

所有可选高级配置均通过环境变量控制，无需修改代码：

| 环境变量 | 说明 |
| :--- | :--- |
| `JLAB_MANAGER_DATA_DIR` | SQLite 数据与加密密钥 `secret.key` 存放目录（默认 `~/.local/share/jlab-manager`）。 |
| `JLAB_MANAGER_TRUSTED_LAB_BASES` | 允许同源嵌入 `/jupyter/{lab_id}/` 的 JupyterLab API 基址白名单（空格分隔）；设为 `none` 可全局禁用同源代理。默认信任所有显式登记的实例。 |
| `JLAB_MANAGER_PUBLIC_ORIGIN` | 启用 TLS 或反向代理网关模式时对外暴露的公网 Origin。 |
| `JLAB_MANAGER_ALLOWED_CLIENT_IPS` | 客户端精确 IP 白名单（空格分隔，需配合 `--ssl-certfile`/`--ssl-keyfile` 与 `JLAB_MANAGER_PUBLIC_ORIGIN`）。 |
| `JLAB_MANAGER_PROXY_SECRET` | 回环网关模式下校验 `X-JLab-Manager-Proxy-Key` 的共享密钥。 |
| `JLAB_MANAGER_CONFIGURE_BOS_URI` | 可选：配置多机环境同步使用的对象存储包地址（如 `bos://bucket/path/configure.tar`）。 |
| `JLAB_MANAGER_BOS_BACKUP_PREFIX` | 可选：`scripts/backup_bos.py` 定时热备 SQLite 使用的对象存储目录前缀（如 `bos://bucket/path/backup`）。 |
| `JLAB_MANAGER_HOSTFILE_PATHS` | 可选：多机节点数探测的额外 hostfile 路径列表（冒号分隔）。 |

---

## 安全模型

- **凭据加密保管**：上游 Jupyter Token 使用本地密钥（`secret.key`）加密落盘，绝不回传给浏览器；若终端输出中意外包含 Token 文本，代理层会自动脱敏。
- **同源写保护与 WebSocket 校验**：所有写接口与 WebSocket 建连均强制校验同源 `Origin`，并拒绝携带查询参数的 WebSocket 地址；非网关模式下忽略客户端伪造的 `Forwarded` / `X-Forwarded-*` 头。
- **同源代理边界提示**：`/jupyter/{lab_id}/` 与控制面共享浏览器同源权限，请勿接入不受信任的 JupyterLab 服务。

---

## 开发与验证

```bash
# 运行后端单元测试
PYTHONPATH=src .venv/bin/python -m unittest discover -s tests

# 运行隔离环境的 Chromium 端到端回归（使用本地 mock fixture，绝不触碰线上机器）
PLAYWRIGHT_CORE=/path/to/playwright-core CHROMIUM_PATH=/path/to/chrome node smoke.cjs
```

---

## 开源协议

本项目基于 **GNU Affero General Public License v3.0 (AGPL-3.0)** 开源，详见 [LICENSE](./LICENSE)。

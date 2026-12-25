<p align="center">
  <img src="assets/icons/ygdria-forest-mark.png" alt="Ygdria" width="96" height="96" />
</p>

<h1 align="center">Ygdria</h1>

<p align="center">
  <strong>单用户 · 自托管的个人知识库</strong><br />
  树形笔记 · Tiptap 富文本 · 端到端加密的受保护笔记 · 基于游标的增量同步 · 面向 AI 的 ETAPI
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/Node.js-24%20LTS-339933?logo=node.js&logoColor=white" />
  <img alt="pnpm" src="https://img.shields.io/badge/pnpm-10-CC3534?logo=pnpm&logoColor=white" />
  <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white" />
  <img alt="Fastify" src="https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white" />
  <img alt="SQLite" src="https://img.shields.io/badge/SQLite%20%2B%20FTS5-003B57?logo=sqlite&logoColor=white" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-43-47848F?logo=electron&logoColor=white" />
  <img alt="Capacitor" src="https://img.shields.io/badge/Capacitor-7-119DFF?logo=capacitor&logoColor=white" />
  <img alt="Self-hosted" src="https://img.shields.io/badge/self--hosted-2EA043?logo=server&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-0D8A2B?logo=apache&logoColor=white" />
</p>

<p align="center">
  <a href="#特性">特性</a> ·
  <a href="#架构概览">架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#自托管部署">自托管</a> ·
  <a href="#安全模型">安全</a> ·
  <a href="#ai-与自动化etapi">AI / ETAPI</a> ·
  <a href="#文档">文档</a>
</p>

---

Ygdria 是一个为个人打造的、**自托管、本地优先**的知识库。它用一个 Fastify 进程在同一端口同时托管 Web 界面与 API，以树形层级组织笔记，正文采用 Tiptap JSON（权威格式）并可双向转换为 Markdown。笔记可以「克隆」到多个位置，支持受保护笔记的端到端加密、全文检索、修订历史、代码笔记与附件。多端通过基于游标的增量变更日志同步，桌面端远端访问由 Electron 主进程代理，渲染进程不持有设备令牌。

Ygdria 不是多人实时协作工具，也不使用 CRDT：它的同步模型面向「同一常驻服务器 + 多客户端」以及离线搬运、定期备份与多端合并。

> 以 Apache License 2.0 发布。详见 [许可证](#许可证) 与仓库根目录的 [LICENSE](LICENSE)。

---

## 特性

- **树形笔记与克隆（clone）**：一棵可拖拽的笔记树，同一篇笔记可出现在多个位置（通过 placement 关联），支持乐观更新与即时反馈。
- **富文本与 Markdown 双视图**　编辑器使用 Tiptap 和 ProseMirror。切换到源码视图时生成 Markdown，修改后保存或退出时更新正文。源码视图、文件导入导出和本机接口共用[往返规则](docs/design/02-详细设计/2.7-导入导出与外部访问.md#markdown-往返)。对齐、复杂表格等格式通过内嵌 HTML 保留。
- **代码笔记**　提供 15 种以上语言的语法高亮、行号、复制与语言选择。源码超过 100 KiB 或 10,000 行时，长行可横向滚动，行号随窗口更新，编辑和复制保留全部源码。超过 100 KiB 时跳过语法高亮。
- **受保护笔记（端到端加密）**：以主密码派生 AES-256-GCM 密钥，正文在客户端加密后才上传；服务端只存密文，无法解密，也不进全文检索、修订与归档。
- **修订历史与 GitHub 风格差异**：查看任意修订与当前正文的 unified diff，支持整体回退，代码笔记还可逐区块回退。
- **保存冲突处理**：直接保存走乐观并发（`expectedVersion`），版本过期时弹出冲突对话框，对比「远端当前版 vs 本地未保存编辑」并提供保留/采用/稍后处理三种选择。
- **正文内查找与替换（Ctrl+F / Cmd+F）**：覆盖富文本与 Markdown 源码两种视图，支持区分大小写、全字匹配（中文按字成词），只读笔记禁用替换。
- **全文检索（SQLite FTS5）**：对正文与 tag 进行搜索，可随时在线重建索引或只读校验。
- **附件**：文件存储适配器、共享附件与清理任务，支持按哈希分片上传/下载。
- **增量同步**　客户端按游标拉取变更。永久删除保留删除事件。日志裁剪后，客户端依据协议 2 完整快照核对已同步笔记。
- **面向 AI 的 ETAPI**：本机 AI 工具与自动化可通过桌面「AI 与外部访问」开关读取、搜索与编辑笔记；MCP 适配器位于 `apps/mcp`。
- **多端形态**：同一份 Web 前端同时用于浏览器、Electron 桌面（Windows 安装包）与 Capacitor 移动端（Android / iOS）。
- **深色模式**：浅色 / 深色 / 跟随系统三档，由「设置 → 外观」切换；首帧前写入 `data-theme` 属性避免闪烁，深色样式完全由设计令牌驱动。
- **标签系统**：为笔记添加 `tags` 属性，服务端聚合 `GET /api/v1/tags` 提供按使用次数排序的标签统计，并支持按标签检索。
- **归档与子树保护**：单篇笔记可归档（`PATCH /api/v1/notes/:id/archive`），整棵子树可一键加密保护（`protectSubtree`）；受保护子树的标题与正文都在客户端解密后才可见。
- **多标签页与拖拽排序**：工作区支持多标签页，可拖拽重排、固定与在新窗口打开；切换或拖拽时保留各标签的滚动位置。
- **表格行列管理**：富文本表格支持插入 / 删除行与列、列宽保留，并配合 GitHub 风格差异回退。
- **查看与编辑**：已有笔记默认只读。桌面端可双击正文原位编辑，或按 Ctrl/Cmd + E 切换模式。F2 编辑标题，Ctrl/Cmd + S 保存，Esc 退出编辑，F11 切换专注模式。停顿 10 秒或连续输入 15 秒后提交草稿。
- **桌面端自动同步**：编辑期间继续增量同步。存在待保存修改或冲突的笔记暂缓传输，其他笔记继续同步。
- **附件图片预览**：图片类附件可在笔记内联预览，其它附件仍走下载 / `Range` 分块下载。

---

## 架构概览

### 单端口拓扑

Fastify 在同一端口提供 React 静态资源与 REST API。桌面内嵌服务还提供本机 ETAPI。独立服务默认监听 `127.0.0.1:4318`，通过 HTTPS 反向代理提供远端访问。

```text
浏览器 / Electron Renderer / Mobile
             │ HTTP（远端经 HTTPS 反向代理）
             ▼
      Fastify（默认 127.0.0.1:4318）
       ├─ React SPA（apps/web/dist）                          ← 公开
       ├─ /api/v1/health、/ready、/auth/config、/devices/initialize、/auth/login/*、/devices/pair  ← 独立服务公开
       ├─ /api/v1        REST（桌面使用本地令牌，独立服务使用设备令牌）
       └─ /etapi         仅桌面内嵌服务提供，受本机来源与桌面开关限制
             │
             ▼
       应用用例（application） → 领域判定（domain）
             │
             ▼
       持久化接口 → SQLite（WAL + FTS5）和附件目录
```

### 两种运行形态

同一份 `buildApp` 代码支持两种部署形态，仅由启动参数区分：

- **形态 A（桌面内嵌）**　Electron 主进程启动 Fastify，固定监听 `127.0.0.1:4318`。本地应用接口校验本次启动生成的令牌。数据库位于用户应用数据目录。
- **形态 B（独立服务器）**：`apps/server` 直接运行；多端经反向代理 HTTPS 连接，设备认证强制启用。

### 桌面端远端代理

当桌面端要把本地知识库与某台形态 B 服务器同步时，**渲染进程绝不直接请求远端**。所有远端调用由 Electron 主进程代理：主进程持有 `serverUrl` 与 `deviceToken`（`safeStorage` 加密落盘），执行路径白名单、强制 HTTPS、SSRF 防护，并拦截认证响应中的 `deviceToken` 直接写入 `safeStorage`——渲染进程永不知晓 `deviceToken` 明文。这让 CSP 无需放宽、远端无需为桌面开 CORS 例外。

### 模块边界与依赖方向

客户端由 Web 和 Reader 调用 `client-core`，共同使用 `workspace-ui` 和 `editor`。服务端由 HTTP 路由和后台任务调用 `application`，用例以 `domain` 作出业务判定。服务宿主向用例注入 `database` 与 `storage` 的实现。`Devices` 为每个服务实例保留独立的内存会话，设备凭据不进入同步日志。详见[架构分层](docs/design/01-架构设计/1.1-系统架构.md#架构分层与依赖关系)。

---

## 技术栈

| 层级 | 技术 | 用途 |
| --- | --- | --- |
| Web | React 19、TypeScript、Vite 8 | 三栏知识库界面；TanStack Query 管服务端数据，Zustand 管本地 UI 状态。 |
| 编辑 | Tiptap 3 / ProseMirror | 正文权威 JSON；Markdown 用于导入导出、源码视图与 ETAPI。 |
| 服务 | Fastify 5、Zod | REST、ETAPI、增量同步端点、维护任务调度与静态资源托管。 |
| 领域 | TypeScript 领域规则 | 版本、系统节点限制、正文投影、附件引用与同步冲突。 |
| 存储 | SQLite、Drizzle、better-sqlite3、FTS5 | 本地优先持久化、迁移、备份恢复与全文搜索。 |
| 桌面 / 移动 | Electron 43、Capacitor 7 | 复用 Web 前端；桌面主进程代理远端同步，移动端连接远端 HTTPS API。 |
| 界面样式 | 设计令牌（CSS 自定义属性） | `packages/workspace-ui/src/styles/foundation/tokens.css` 为唯一主题来源；已移除 Tailwind，深色主题以令牌覆盖实现，编辑器调色板跨主题保持一致。 |

---

## 快速开始

运行环境统一使用 **Node.js 24 LTS，至少 24.22.1**；仓库根目录的 `.nvmrc` 已固定版本，建议用 `nvm` / `nvm-windows` 自动读取。包管理通过 **Corepack + pnpm 10**。

### 方式一：本地从源码运行（推荐体验）

```powershell
# 安装工作区依赖
corepack pnpm install

# 创建或升级 SQLite 数据库（可安全重复执行）
corepack pnpm --filter @ygdria/database migrate

# 构建 Web 界面，使 Fastify 可在同一端口托管它
corepack pnpm --filter @ygdria/web build

# 启动完整应用
corepack pnpm dev:server
```

打开 `http://127.0.0.1:4318`。正常使用只需要这一个服务端进程。

### 方式二：开发模式（热更新）

修改 Web 界面时另开终端启动 Vite（默认 `http://localhost:5173`），它把 `/api`、`/etapi` 代理到 `127.0.0.1:4318`：

```powershell
corepack pnpm dev
```

Vite 只提供热更新，不替代后端服务，也不是正式运行所必需的。

### 方式三：桌面安装包

Windows 安装包由 CI 在打 `v*` 标签时构建。本机打包需要安装 Visual Studio 的 C++ 桌面开发工具（MSVC 和 Windows SDK）。以下命令同时构建知识库和 [Ygdria Reader](apps/reader/README.md)，在 `apps/desktop/dist/` 生成一个 NSIS 安装包。

```powershell
corepack pnpm dist:win
```

安装目录和 `apps/desktop/dist/win-unpacked/` 均提供两个可执行程序。快速启动软件可直接添加对应的 EXE，无需填写参数。开始菜单和桌面保留各自的快捷方式。笔记和 Reader 共享一份 Electron 运行时，可以同时运行，分别使用独立的用户目录与单实例锁。

| 可执行程序 | 启动行为 |
| --- | --- |
| `Ygdria.exe` | 打开知识库，加载 Web 界面并启动本地 API |
| `YgdriaReader.exe` | 只读打开 Markdown、源码和其他 UTF-8 文本，不启动本地 API 或数据库 |

安装包同时包含 MCP 模块（`resources/mcp/index.js`）。知识库将数据库保存在当前用户的应用数据目录，使用固定地址 `127.0.0.1:4318` 提供本地界面与 ETAPI。端口被占用时会提示关闭占用程序后重试。Reader 可通过 Windows 的“打开方式”接收 `.md` 和 `.markdown` 文件。

### 方式四：Linux 独立服务包

CI 生成的 `linux-x64` 独立服务包内嵌 Node 24 运行时，目标服务器无需安装 Node.js、pnpm 或 tsx；解压后运行 `./start.sh`。首次启动会创建 `~/.config/ygdria/ygdria.ini`，数据库默认位于 `~/.local/share/ygdria/ygdria.db`，附件目录与其同级。

---

## 自托管部署

### 形态 B 的独立服务器

```text
手机 / 远程浏览器 / 第二台桌面
        │ HTTPS（反向代理）
        ▼
   反向代理（强制 HTTPS + HSTS，限制请求体/连接数/登录速率）
        │
        ▼
   Ygdria 独立服务（Fastify，设备认证强制启用）
```

- 服务端始终只监听 `127.0.0.1`；远端访问**必须**经反向代理并配置 HTTPS。
- 配置只读取 `~/.config/ygdria/ygdria.ini`，**不支持环境变量覆盖**。首次启动自动生成：

  ```ini
  [server]
  port = 4318
  host = 127.0.0.1
  origin = http://localhost:5173
  ; 反向代理的 IP/CIDR，逗号分隔；未使用反代时留空
  trusted_proxy =

  [storage]
  database_url = /home/you/.local/share/ygdria/ygdria.db

  [web]
  web_dist =
  ```

- 若把 `host` 改为非 loopback 地址，必须在反代层配置 HTTPS；反代部署时 `origin` 须为实际 HTTPS 站点源，`trusted_proxy` 只填该反代 IP/CIDR，且防火墙必须拒绝公网直接访问 Node 监听端口。
- 就绪探针 `GET /api/v1/ready` 专为负载均衡/编排器设计：不限速、不认证，SQLite 与附件目录可用时返回 `200`，否则 `503`，不暴露内部错误细节。

### 设备认证与配对（形态 B）

独立服务器始终启用设备认证，采用 **统一主密码派生 + PAKE（SRP-6a）挑战响应** 模型：用户只维护一个主密码，客户端从它派生两套彼此隔离的材料——`fileKey`（受保护笔记加密）与 `accessSecret`（作为 SRP-6a 的「密码」）。认证与受保护会话的边界见[启动认证、设备登录与配对](docs/design/02-详细设计/2.5-认证与保护.md#启动认证设备登录与配对)。

> 安全提示：首次初始化（`/api/v1/devices/initialize` 是一次性公开端点，谁先成功提交谁就设定主密码）完成前，不要把反向代理开放到不可信网络。建议先经本机或受控隧道完成初始化，再开放公网入口。

---

## 安全模型

- **统一主密码**：同一个主密码既用于设备认证（派生 `accessSecret` 走 SRP-6a），也用于受保护笔记的端到端加密（派生 `fileKey`）。两条派生路径使用独立的随机盐与上下文字符串，互不复用。
- **受保护笔记（E2E）**：主密码永不离开客户端，AES-256-GCM 密钥只存在于客户端内存；服务端只存密文、`content_hash`、空 `plain_text` 与校验值，无法解密，也不进 FTS、历史与归档。
- **设备令牌**：纯内存、不持久化，只保存 `sha256(token)`；固定 **5 天滑动闲置超时**，服务器重启即全部失效，需重新走 SRP 登录。主密码明文、`fileKey`、`accessSecret`、`deviceToken` 明文均不离开客户端或不持久化。
- **登录失败不区分原因**（统一 `401`），避免泄露用户枚举或 verifier 状态；同一来源连续失败 5 次暂停登录 30 秒。

---

## AI 与自动化（ETAPI）

ETAPI 让本机 AI 工具和外部自动化在用户授权的范围内读取、搜索与编辑笔记，默认以 Markdown 作为交换格式（内部由 Ygdria 转换为 Tiptap JSON）。

- 仅由**桌面应用的本机 loopback 服务**提供，在「设置 → 安全 → AI 与外部访问」中开启；不需要访问令牌。
- 服务端校验实际 loopback socket、Host 和本机原生客户端请求头，拒绝浏览器请求；外部请求不能访问 `/api/v1/*`。
- [MCP 使用说明](apps/mcp/README.md)列出接入方式和工具。接口条件见[本机外部访问需求](docs/requirements/01-Windows端.md#1131-外部访问开关与授权边界)，处理流程见[AI 与本机外部访问](docs/design/02-详细设计/2.7-导入导出与外部访问.md#ai-与本机外部访问)。

---

## 同步与多端访问

Ygdria 提供**基于游标的增量同步**（`/api/v1/sync/changes|push|advance|cursor`），不是 CRDT，也不做细粒度多人实时协作。

- 首选多端模式：多客户端连接同一个常驻服务器进程（单一 SQLite 权威库），并发由乐观版本号 `expectedVersion` / `If-Match` 控制，冲突返回 `409`。
- 远端按顺序提供增量变更。设备无法续传时，先获取并确认完整快照。已同步笔记在快照中缺席且仍有本地修改时，先用新标识保留修改，再移除旧标识。详见[多端同步与冲突处理](docs/design/02-详细设计/2.6-远端与同步.md#多端同步与冲突处理)。
- 设备令牌不跨库迁移（纯内存）；受保护笔记因客户端加密而天然可随增量同步迁移。
- 移动端的唯一服务地址来自「设置 → 目标服务器地址」（`settings.syncServerUrl`）；历史上独立的移动端端点（`ygdria.api`，Capacitor Preferences）已在启动时一次性并入 `syncServerUrl`，后续重连一律使用该地址。

---

## 项目结构

| 包 / 应用 | 职责 |
| --- | --- |
| `apps/server` | Fastify HTTP 适配器、静态资源托管、进程生命周期、认证 hook、增量同步端点、维护任务调度。 |
| `apps/web` | React 三栏工作区界面（TanStack Query + Zustand）、ProtectedClientSession（端到端加密）、RemoteProxyClient（桌面端 IPC 代理）、Markdown 导入与源码视图、搜索/归档/设置页面。 |
| `apps/desktop` | Electron 主进程：本地 Fastify 内嵌、远端代理 IPC、safeStorage 凭据存储、路径白名单与 SSRF 防护、NSIS 安装程序打包。 |
| `apps/mobile` | Capacitor 壳（Android/iOS）：复用 `apps/web` 的 SPA（`webDir: ../web/dist`），集成原生状态栏/深色模式、键盘 resize、Android 返回键、安全凭据存储与移动端笔记树抽屉。 |
| `apps/reader` | 本地文件授权、阅读窗口、变更监视和 PDF 输出。 |
| `packages/application` | 笔记、目录、同步、保护、外部访问与维护用例，定义事务和存储接口。 |
| `packages/domain` | 版本、保护、位置、同步冲突、访问和引用规则。 |
| `packages/database` | SQLite 连接、迁移、查询、全文与内链投影、维护、备份和恢复。 |
| `packages/storage` | 附件暂存、摘要、受控存储键与物理清理。 |
| `packages/client-core` | 草稿、客户端同步、保护会话、传输与阅读会话。 |
| `packages/document` | 文档结构、Markdown 转换、纯文本、内链及附件引用提取。 |
| `packages/editor` | Tiptap 编辑与阅读、代码高亮、表格布局、正文查找替换。 |
| `packages/workspace-ui` | 窗口布局、目录树、标题大纲、共用样式和词典。 |
| `packages/contracts` | Zod 契约、跨端类型、协议和系统常量。 |
| `packages/api-client` | 浏览器与移动端共用的 HTTP 封装（携带本地令牌与设备令牌、`X-Ygdria-Sync-Origin` 头、SRP 认证调用）。 |

---

## 数据库与维护

```powershell
# 全文检索：只读校验 / 从 notes 重建 FTS 与内链
corepack pnpm check-search-index
corepack pnpm rebuild-search-index

# 完整性检查（发现问题时退出码 1）；--fix 重建可再生的 FTS 与 plain_text
corepack pnpm ygdria doctor
corepack pnpm ygdria doctor --fix

# 离线备份与恢复（须先停服）
# 备份默认使用独立服务 INI 指定的数据库及同目录的 attachments。
# 备份桌面库时将 YGDRIA_DATABASE_URL 设为桌面数据库的绝对路径。
corepack pnpm ygdria backup            # 默认 ~/ygdria-backups
corepack pnpm ygdria backup:list
corepack pnpm ygdria backup:verify <dir>
corepack pnpm ygdria restore <dir> [restore-root]
```

服务端还提供在线维护任务（`POST /api/v1/maintenance/database?rebuildFts=true`，`GET /api/v1/maintenance/status`），文件库维护使用独立连接，各项手动任务互斥，完整维护受冷却期限制。

---

## 文档

| 文档 | 内容 |
| --- | --- |
| [需求规格说明](docs/requirements/requirements.md) | 按 Windows 端、移动端和 Linux 端分列功能需求及输入、输出、用户、服务和通信接口需求。 |
| [软件设计说明](docs/design/design.md) | [架构设计](docs/design/design.md#架构设计)说明系统分层和模块分工，[详细设计](docs/design/design.md#详细设计)按功能说明处理流程。[专项设计](docs/design/design.md#专项设计)收录接口、数据和配置约定。 |
| [架构决策](docs/decisions/) | 长期架构约束决策记录（`ADR-001` 至 `ADR-006`）。 |
| [MCP 适配器](apps/mcp/README.md) | 在本机 MCP 客户端中接入 Ygdria，使用搜索、树浏览和受限写入工具。 |

---

## 开发

```powershell
corepack pnpm typecheck   # 仅 TypeScript 类型检查（不生成产物）
corepack pnpm test        # 运行测试（Vitest）
corepack pnpm build       # 构建所有工作区
corepack pnpm lint        # 校验中英文案完整性（= check-i18n，扫描 Web、Reader 与共享界面）
corepack pnpm check-i18n  # 校验中英文案完整性（同 lint）
corepack pnpm review:impact     # 比较 HEAD 与工作区，含未跟踪文件
corepack pnpm check:docs        # 提取配置名称，由 Ariadra 核对资料、导航、模块图、影响映射和配置记录
corepack pnpm check:consistency # 再核对提取器、Mermaid 语法、协作场景、接口、数据库、配置值和依赖方向
corepack pnpm check:core        # 一致性检查、工程脚本、文案和性能预算
corepack pnpm test:regression  # 运行表格、搜索、笔记树及数据健康检查相关测试
corepack pnpm check:quality  # 运行 check:core 和 test:regression，不启动 Electron
```

### 一致性检查

开发前用 `corepack pnpm review:impact --id REQ-020` 查询表格操作，或用 `corepack pnpm review:impact --path packages/editor/src/table-actions.test.ts` 查看该文件的逐条用例和需求编号。结果中的 `cases` 列出查询文件中的用例，`trace` 按需求区分实现入口和测试位置。列入 `unmapped` 的文件可从[源码目录](docs/design/01-架构设计/1.3-工程结构与部署.md#源码目录)和实际调用关系核对影响。

需求允许没有测试。已有的产品测试在每个 `it` 或 `test` 声明上一行标注 `// REQ-020`，同时验证多个条款时用顿号分隔。参数化用例只标一次。仅验证构建流程、测试框架等内部行为的用例写明 `// 工程检查` 和具体对象。[用例追溯规则](docs/design/01-架构设计/1.3-工程结构与部署.md#维护影响映射与配置记录)说明场景、性能检查及查询方法。

提交前运行 `corepack pnpm check:consistency`，需要 Python 3.10+ 和已安装的工作区依赖。检查使用内存数据库和进程内通信，不监听端口，不访问个人库。代码变更还需按影响范围复测。

[CI](.github/workflows/build.yml) 在推送、拉取请求和手动运行时执行同一命令。检查失败会使 `verify` 失败，后续发布任务依赖该结果。差异摘要列出未映射路径。一致性检查要求 Reader、图表和识别到的配置入口登记在相应设计分册，并核对持久化配置是否有记录。其他未映射文件仍需人工追踪。见[维护影响映射与配置记录](docs/design/01-架构设计/1.3-工程结构与部署.md#维护影响映射与配置记录)。

Windows CI 单独执行 `test:visual` 和 `test:startup`。这两项检查会启动离屏 Electron 进程。

性能与视觉检查的入口见[工程检查](docs/design/01-架构设计/1.3-工程结构与部署.md#工程检查)。

界面文案支持简体中文（`zh-CN`）与英文（`en`），由 `packages/workspace-ui/src/i18n.ts` 管理，根据浏览器语言自动检测。

---

## 已知边界

- **无实时通道**：服务端不再提供 WebSocket 事件端点；实时推送是后续可选扩展。
- **同步冲突**　直接保存遇到版本冲突时，工作区提供本地和远端内容供用户选择。增量同步按修改时间合并，检测到的冲突在[同步冲突面板](docs/requirements/01-Windows端.md#1116-多端同步与迁移)单独处理。
- **非多人协作**：同步不做字段级冲突，不适合双向高频实时协同。

---

## 许可证

Ygdria 以 **Apache License 2.0** 发布。

- 你可以自由使用、修改、再分发（含闭源与商业用途），只需保留版权与许可声明。
- 修改的文件须注明改动；若发行衍生作品，需附上 `LICENSE` 文本，并保留原有版权、专利、商标与署名声明。
- 许可证**明确授予专利使用权**，并对发起专利诉讼的情形终止专利授权（见第 3、5 条）。
- 软件按「原样（AS IS）」提供，不附带任何担保；作者与贡献者不承担由此产生的任何责任（见第 7、8 条）。

完整条款见仓库根目录的 [LICENSE](LICENSE) 文件。版权归属：Copyright 2026 Ygdria contributors。

---

<p align="center">
  Ygdria · 你的个人知识树，自己托管，端到端守护。
</p>

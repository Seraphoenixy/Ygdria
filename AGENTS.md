# Ygdria 项目记忆（权威）

本文件是项目级 Agent 记忆的唯一权威来源，只记录稳定、明确且已由代码、文档或验证结果支持的事实与规则。临时结论、任务上下文、一次性运行结果和推测先写入 [`.agent/memory/`](.agent/memory/)，不得直接追加到这里；候选事实经过交叉验证并确认具有长期价值后，才可提升到本文件。若记忆与当前代码或文档冲突，应先停止假设、核对实现并更新记忆。

## 项目定位与运行

- Ygdria 是单用户、自托管、本地优先的个人知识库；它不是多人实时协作系统，也不使用 CRDT。
- 工作区由 `apps/*` 与 `packages/*` 组成，使用 Node.js 24.x、Corepack + pnpm 10；TypeScript 采用严格模式和 ES Modules。
- 正常运行时由一个 Fastify 进程同时提供 React SPA、REST API 和 ETAPI，默认监听 `127.0.0.1:4318`。Vite 仅用于开发热更新并代理 `/api`、`/etapi`，不替代服务端。

## 架构与模块边界

客户端由表现层调用 `client-core`，服务入口调用 `application`，应用用例使用 `domain` 的纯规则。`database` 和 `storage` 实现 `application/ports` 中的接口。由服务宿主装配实现，HTTP 路由、IPC 和 React 组件不承担事务或领域裁决。跨包使用公开导出，依赖边界见 [结构检查](scripts/quality/structure.test.mjs)。

- `apps/server`：Fastify 适配器、静态资源托管、认证 hook、同步端点和维护调度。
- `apps/web`：React 工作区、TanStack Query/Zustand 状态、编辑器界面、客户端加密会话和桌面远端代理客户端。
- `apps/desktop`：Electron 主进程、本地 Fastify、远端 IPC 代理、`safeStorage` 凭据存储及 SSRF/路径白名单防护。
- `apps/mobile`：Capacitor 壳，复用 `apps/web` 的 SPA 和移动端原生集成。
- `apps/mcp`：stdio MCP 适配器，只通过本机 ETAPI 的 HTTP 契约访问笔记，不直接依赖领域层或数据库。
- `apps/reader` 通过独立 Electron 主进程授权读取文档。与笔记复用工作区和编辑器，不加载数据库或笔记同步。
- `packages/application` 通过组合组织笔记、目录、附件、保护、查询、同步、外部操作和维护。事务内统一处理正文投影和变更记录。
- `packages/domain` 定义版本、保护、位置、同步和引用规则，不依赖数据库和平台。
- `packages/database` 提供 SQLite、迁移、投影、查询仓库和维护，`packages/storage` 提供附件文件操作。
- `packages/client-core` 处理草稿、保护会话、同步、文件阅读及导入导出，`packages/api-client` 封装 HTTP。
- `packages/document` 提供文档结构和转换，`packages/contracts` 提供 Zod 契约及同步约束。
- `packages/editor` 提供 Tiptap 编辑与阅读，`packages/workspace-ui` 提供共享布局、导航、主题和词典。

## 必须保持的设计约束

- 正文权威格式是 Tiptap JSON；Markdown 是导入、导出、源码视图和 ETAPI 的交换格式，不应重新引入独立的 Markdown 权威缓存。
- 正文保存使用乐观并发（`expectedVersion`/`If-Match`），正文、修订和 FTS 投影应在同一 SQLite 事务内保持一致。受保护笔记由客户端加密，服务端仅处理密文，不进入 FTS 和普通修订路径。
- 多端同步基于 `sync_change_log`、`sync_cursors` 和协议 2 权威快照的游标增量机制。删除事件保留在变更日志中，永久删除不保留墓碑；快照缺席表示删除，旧客户端返回 426。不要把它实现成 CRDT 或多人实时协作。
- 独立服务的远端访问必须经 HTTPS 反向代理；桌面渲染进程不直接请求远端，也不得持有明文 `deviceToken`，远端调用由 Electron 主进程完成。
- MCP 仍是独立 stdio 进程，只能调用 `/etapi/*` 并携带 `X-Ygdria-External-Access: 1`；不得 import `packages/domain` 或 `packages/database` 绕过 ETAPI。
- TanStack Query 只管理服务端数据和请求状态；Zustand 只管理本地 UI 状态；Tiptap 的实时 ProseMirror 文档留在编辑器内部。

## 开发命令与编码规范

统一使用 `corepack pnpm`，常用命令如下：

```powershell
corepack pnpm install
corepack pnpm --filter @ygdria/database migrate
corepack pnpm dev:server       # 正常单端口运行
corepack pnpm dev              # Vite 热更新；另需 dev:server
corepack pnpm dev:mcp          # stdio MCP；由 MCP 客户端启动时通常不需要
corepack pnpm review:impact    # 按工作区差异定位影响，也可追加 --id、--path 或 --base
corepack pnpm check:consistency # 需求、模块图与职责表、Mermaid 语法及项目契约
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm lint             # i18n 硬编码检查
corepack pnpm check-search-index
corepack pnpm rebuild-search-index
corepack pnpm ygdria doctor
```

- 新增功能、修改行为或调整实现机制前，用 `review:impact` 按需求编号和计划修改的路径定位影响。沿调用方、共享模块、持久化和异常路径补查未映射的文件。必须逐项核对需求、架构设计、详细设计、专项设计、使用说明和测试，随实现同步更新受影响的原件，保留未受影响的内容。
- 新增或修改配置项、持久化文件、存储键、默认值、容量限制、超时或回退策略时，必须核对[配置设计](docs/design/03-专项设计/3.3-配置设计.md)及对应功能的详细设计。按实际行为记录存储位置、读写条件、默认值、生效范围和失败行为。新增、移动或删除实现入口时，同步维护设计章节的 `关联需求` 和 `实现位置`，按编号和路径[双向验证](docs/design/01-架构设计/1.3-工程结构与部署.md#维护影响映射与配置记录)。
- 项目必查范围和关键关联由 [Ariadra 配置](.ariadra/config.json)声明。新增存储方式时核对[配置提取器](scripts/quality/consistency/persistence.mjs)及其测试。通用检查逻辑在 Ariadra 仓库维护，按[同步流程](docs/design/01-架构设计/1.3-工程结构与部署.md#ariadra-检查脚本)更新项目副本。
- 完成后及提交前重新运行 `corepack pnpm review:impact` 和 `corepack pnpm check:consistency`（Python 3.10+）。核对已暂存、未暂存、新增及删除的文件，逐项对照本次需求、最终差异、文档和实际断言，复核未映射项及自动检查未覆盖的行为。按改动范围复测，不为通过检查更改原有判据。参见[工程检查](docs/design/01-架构设计/1.3-工程结构与部署.md#工程检查)。
- 本地测试默认不启动 Ygdria、Reader 或 Electron。仅在用户明确要求时运行本地应用启动、截图或其他 Electron 验证。
- 格式化遵循根目录 `.prettierrc.json`：2 空格、分号、双引号、尾随逗号、100 列。
- UI 文案必须接入现有 i18n 系统；`corepack pnpm lint` 是提交前的硬编码检查。
- 主题令牌的唯一来源是 `packages/workspace-ui/src/styles/foundation/tokens.css`；不要重新引入 Tailwind 或绕过令牌系统写主题色。
- 修改数据库模型、正文编解码、同步边界或认证协议时，必须同时检查对应迁移、领域/适配器代码、测试和 `docs/` 说明。

## 详细资料入口

需求见 [`docs/requirements/requirements.md`](docs/requirements/requirements.md)，软件设计见 [`docs/design/design.md`](docs/design/design.md)，架构决策见 [`docs/decisions/`](docs/decisions/)，MCP 安装与工具说明见 [`apps/mcp/README.md`](apps/mcp/README.md)。

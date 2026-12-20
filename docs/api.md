# API 与内容格式

## 1. REST API

所有应用 API 使用 `/api/v1` 前缀。认证有两层（详见 [认证、受保护笔记与同步边界](auth-and-sync.md)）：

- `X-Ygdria-Local-Token`：本地共享令牌，由 `buildApp({ localToken })` 启用时强制校验；形态 A 默认不设置。
- `Authorization: Bearer <deviceToken>`：独立服务始终启用。`/api/v1/health`、`/api/v1/auth/config`、`/api/v1/devices/initialize`、`/api/v1/auth/login/challenge`、`/api/v1/auth/login/verify`、`/api/v1/devices/pair` 为公开路径，其余 `/api/*` 需设备令牌。`/etapi/*` 仅由桌面本机服务注册，需本机 loopback 来源、`X-Ygdria-External-Access: 1` 和桌面外部访问开关，不使用设备令牌或短期令牌；完整契约见 [ETAPI：AI 与外部自动化](etapi.md)。设备令牌采用统一的 **主密码派生 + PAKE（SRP-6a）挑战响应** 模型签发，详见 [认证、受保护笔记与同步边界](auth-and-sync.md)。
- `X-Ygdria-Sync-Origin`：可选请求头，仅形态 A（桌面内嵌）有效。值为 `remote` 时，服务端跳过该请求的 `sync_change_log` 写入，避免远端拉取的变更在本地再次产生同步记录形成循环。形态 B 忽略此头部。

主要资源：

| 方法           | 路径                                   | 用途                                        |
| -------------- | -------------------------------------- | ------------------------------------------- |
| `GET`          | `/api/v1/tree`                         | 默认返回完整 placement 扁平列表。`withVersion=1` 返回同一 SQLite 读事务中的 `{ version, items }`，其中 `items` 为原列表。 |
| `GET`          | `/api/v1/tree/version`                 | 返回 `{ version }`。与已加载目录的版本一致时，无需因本次轮询重新下载目录。 |
| `GET`          | `/api/v1/placements/:id/children`      | 按需读取某节点的子 placement。              |
| `GET`          | `/api/v1/placements/:id/size`          | 读取 placement 及其子树的逻辑存储大小（内容字节 + 附件字节）。 |
| `POST`         | `/api/v1/notes`                        | 创建 text 或 code 笔记及其第一个 placement。两种类型均支持 `tags`，code 笔记支持 `codeLanguage`，默认值为 `plaintext`。        |
| `POST`         | `/api/v1/notes/today`                  | 在日历路径下创建今日笔记。                  |
| `POST`         | `/api/v1/notes/today/ensure`           | 确保今日日期节点存在并返回该节点本身；不会创建日期节点下的普通子笔记。 |
| `GET/PATCH`    | `/api/v1/notes/:id`                    | 读取、更新笔记。`PATCH` 可提交 `content`（明文 JSON）或 `contentCiphertext`（受保护笔记密文）。 |
| `PATCH`        | `/api/v1/notes/:id/archive`            | 请求 `{ "archived": boolean }` 以归档或取消归档。 |
| `GET`          | `/api/v1/notes/:id/revisions`          | 读取该笔记的正文修订历史。                  |
| `GET`          | `/api/v1/notes/:id/revisions/:revisionId` | 读取指定 revision 的正文内容。 |
| `POST`         | `/api/v1/notes/:id/revisions/:revisionId/restore` | 按 `expectedVersion` 恢复正文历史版本。 |
| `POST`         | `/api/v1/revisions/cleanup`            | 裁剪超出保留上限的修订历史；请求体 `{ limit }`，`limit` 为 `-1`（保留全部）或非负整数；返回裁剪结果。 |
| `GET`          | `/api/v1/history?limit=200&includeArchived=false` | 汇总普通与回收站笔记的最近修改记录及根路径；`includeArchived=true` 时包含归档笔记。 |
| `GET`          | `/api/v1/trash/:id`                    | 读取位于回收站中的笔记（只读）。             |
| `DELETE`       | `/api/v1/notes/:id`                    | 将整个笔记实体移入回收站，返回撤销记录 ID。  |
| `POST`         | `/api/v1/notes/:id/restore`            | 恢复该笔记对应的最近一次可撤销删除动作。     |
| `DELETE`       | `/api/v1/notes/:id/permanent`          | 永久删除笔记并触发数据库级联清理，返回 `{ attachmentStorageKeys }`。 |
| `DELETE`       | `/api/v1/trash`                        | 永久删除回收站中所有笔记，返回 `{ count, attachmentStorageKeys }`。 |
| `GET`          | `/api/v1/attachments/:id`              | 下载附件文件（字节流，MIME 类型由元数据决定）。 |
| `GET`          | `/api/v1/attachments/by-hash/:hash`    | 按 SHA-256 哈希下载附件字节流（同步专用，去重传输）。 |
| `POST`         | `/api/v1/attachments/by-hash/:hash`    | 按 SHA-256 哈希上传附件字节流（流式请求体，查询参数 `noteId`、`filename`）；已存在时只建立链接并返回 `existed: true`。 |
| `GET`          | `/api/v1/attachments/unused/count`     | 返回未被任何笔记引用的附件数量。 |
| `DELETE`       | `/api/v1/attachments/unused`           | 清除所有未引用附件并执行存储清理，返回 `{ count, attachmentStorageKeys }`。 |
| `GET`          | `/api/v1/attachments`                  | 列出全部附件及其归属笔记与未使用计数，返回 `{ attachments: [{ id, filename, mimeType, size, createdAt, contentHash, referencingNotes: [{ id, title }] }], unusedCount }`；用于附件整理页。 |
| `GET`          | `/api/v1/attachments/by-hash/:hash/exists` | 按 SHA-256 哈希快速判断附件是否已存在，返回 `{ exists: boolean, id: string \| null }`；单个引用可传 `attachmentId`。批量查询可传逗号分隔的 `ids`，最多 64 个，响应的 `matchedIds` 列出哈希与 ID 均匹配的引用。 |
| `GET`          | `/api/v1/relations?noteId=`            | `outgoingLinks` 按目标笔记去重。`backlinks` 按正文引用逐条返回来源 `noteId`、`title`、片段 `before/label/after` 和同一来源指向该目标的零基序号 `occurrence`。自动链接排除自引用、缺失和已删除的端点，受保护正文不生成片段。 |
| `GET`          | `/api/v1/graph`                        | 知识图谱投影（只读）：非删除、非系统笔记为节点（受保护笔记标题为空串并以 `isProtected` 标记），正文内链 `[[note:...]]`（`kind: "link"`，受保护笔记密文不可解析故不含其内链）为去重后的边；返回 `{ nodes: [{ id, title, isProtected }], edges: [{ source, target, kind }] }`。 |
| `POST`         | `/api/v1/placements`                   | 新增 placement，用于 clone，返回 `{ id, noteId, parentPlacementId, position }`。 |
| `PATCH/DELETE` | `/api/v1/placements/:id`               | 移动（`PATCH`，返回 `{ ok: true }`）或删除（`DELETE`，返回撤销记录 ID）树中的位置。 |
| `PATCH`        | `/api/v1/placements`                   | 批量移动多个 placement；请求体 `{ placementIds, parentPlacementId, position }`，返回 `{ ok: true }`。 |
| `POST`         | `/api/v1/placement-deletions/:id/undo` | 撤销指定 placement 删除。                   |
| `GET`          | `/api/v1/search` | 组合检索笔记。传入 `limit` 或 `offset` 时返回分页结果，省略两者时保留数组响应。 |
| `GET`          | `/api/v1/archived`                     | 按归档时间倒序读取未删除的归档笔记；受保护笔记不在此列表。 |
| `GET`          | `/api/v1/tags`                         | 按使用次数降序返回 `{ tag, count }[]`（最多 100 条）。可选参数 `placementId` 将统计范围限定为指定节点及其后代，同一笔记的多个位置只计一次。排除已删除及受保护笔记，节点不存在时返回 404。 |
| `PATCH`        | `/api/v1/notes/:id/protected`          | 启用或关闭单笔记端到端加密。`{ protected: true, contentCiphertext }` 切换为密文态；`{ protected: false, title, content, propertiesJson? }` 还原为明文并重建 FTS。 |
| `GET`          | `/api/v1/protected-session`            | 读取受保护会话配置：`{ configured, salt, verifier, timeoutMs }`。 |
| `POST`         | `/api/v1/protected-session/setup`      | 设置文件主密码盐、校验值与超时；覆盖已有配置。**设备认证模式下必须携带 `auth` 字段**（官方客户端从同一主密码重新派生的 `{ accessSalt, srpSalt, verifier }`），服务端在同一事务中写入文件材料和 SRP 认证记录；因认证记录被替换，全部现有设备令牌会立即撤销。本地桌面模式（无设备认证）保留原行为——可不携带 `auth`。 |
| `POST`         | `/api/v1/protected-session/change-password` | 主密码变更。请求体 `{ salt, verifier, timeoutMs?, notes: [{ id, contentCiphertext, expectedVersion }], auth: { accessSalt, srpSalt, verifier } }`：客户端用旧密码解密全部受保护笔记，用新密码重新加密后随新文件盐/校验值和新 SRP 记录在**单事务**内提交。任一笔记版本冲突则整体回滚。设备认证模式下 `auth` 必填；成功后 `devices.revokeAll()` 连同当前设备一并撤销所有令牌，强制全部客户端用新主密码重新登录。 |
| `POST`         | `/api/v1/protected-session/clear`      | 清除会话配置（不自动解密已加密笔记）。 |
| `PATCH`        | `/api/v1/protected-session`            | 调整自动锁定超时 `{ timeoutMs }`。 |
| `POST`         | `/api/v1/maintenance/database`         | 后台维护任务：修剪 placement 撤销快照 + `VACUUM` + WAL checkpoint（可选 FTS 重建）。立即返回任务 ID；同一时刻只允许一个任务排队或运行（`409`），15 分钟冷却期内返回 `429`。 |
| `GET`          | `/api/v1/maintenance/status`           | 查询当前或最近一次维护任务的状态（`queued` / `running` / `succeeded` / `failed`）与结果摘要。 |
| `POST`         | `/api/v1/maintenance/search-index`     | 后台触发 `notes_fts` 全文索引的完整重建任务，立即返回任务 ID；状态通过 `GET /api/v1/maintenance/status` 查询。 |
| `POST`         | `/api/v1/maintenance/health-check`     | 启动只读数据健康检查，返回 `{ id }`。与其他维护任务互斥，占用时返回 `409`。 |
| `GET`          | `/api/v1/maintenance/sync-status`      | 只读容量报告：同步元数据（变更日志、peer 游标、存储清理任务、placement 删除记录及兼容墓碑表）的当前行数与保留原因，以及数据库页统计；返回 `{ stats, lastRun, peers }`。 |

数据健康检查通过 `GET /api/v1/maintenance/status` 查询。按启动时返回的 `id` 匹配 `task.id` 和 `task.kind === "health-check"`。`succeeded` 表示检查完成，`task.result.health.issues` 为空表示未发现异常，非空时每项包含异常类别 `kind` 和数量 `count`。报告包含已检查正文数 `notes`、跳过的受保护正文数 `protectedNotes`、修订数 `revisions`、目录节点数 `placements`、索引记录数 `indexedNotes` 和附件记录数 `attachments`。报告不包含记录标识、正文、附件路径或 SQLite 原始错误信息。

**笔记搜索**

- `q` 最多 500 个字符。连续汉字按完整子串匹配，每段至少两个汉字，英文与数字按词前缀匹配。多个词之间取交集。单独输入 `tag:标签名` 等价于按完整标签名过滤。
- `placementId` 限定当前树位置及所有后代，`tag` 精确匹配一个标签，`type` 可取 `text` 或 `code`。可省略关键词，仅按范围或属性过滤。相同笔记只返回一次，`matchedPlacementIds` 只包含范围内的位置。
- `updatedFrom` 包含下界，`updatedBefore` 不包含上界，均为 Unix 毫秒时间戳。设置 `includeArchived=true` 可包含归档笔记。受保护、已删除笔记和系统根、回收站节点不参与搜索。
- `sort` 支持 `relevance`（默认，标题包含完整关键词时优先）、`updated`（最近修改优先）与 `title`（按标题升序）。并列时按修改时间降序、笔记 ID 升序排列。
- `limit` 为 1 至 100，默认 30。`offset` 为非负整数，默认 0。传入任一分页参数时返回 `{ items, total, hasMore }`，其中 `total` 为全部条件过滤后的笔记数。省略分页参数时返回前 30 篇的数组。无效参数返回 400，指定的目录位置不存在时返回 404。

请求参数通过 Zod 校验。错误统一为：

```json
{ "error": { "code": "NotFoundError", "message": "Not found" } }
```

`PATCH /api/v1/notes/:id` 必须提交正整数 `expectedVersion`。服务端使用 `WHERE id = ? AND version = ? AND deleted_at IS NULL` 的条件更新，并在同一条 SQL 中递增版本；受影响行数为零时返回 `409 Conflict`，不会静默覆盖其他客户端的保存。ETAPI 的 `PUT /etapi/notes/:id/content` 使用 `If-Match: <version>` 承载同一条件。Web 客户端命中该 `409` 时会弹出保存冲突对话框，展示远端与本地差异供用户选择（见 [架构设计 §4.1.7](architecture.md#417-保存冲突提示)）。

归档不会修改正文、`content_hash`、placement、附件或 revision；重复请求幂等。已删除笔记归档会返回冲突。`GET /api/v1/search` 与 `GET /api/v1/history` 接受 `includeArchived=true`；默认排除未删除的归档笔记，最近修改仍保留回收站记录以支持恢复。

`DELETE /api/v1/placements/:id` 只针对一个树位置；SQLite 会级联移除其 placement 子树，但不会直接永久删除对应 note。`DELETE /api/v1/notes/:id` 则会移除该实体的全部 placement（包括 clone 位置及其子树）。两种删除都会先写入完整 placement 快照，再将失去全部位置的笔记移入回收站，并返回 `{ "undoId": "..." }`。`POST /api/v1/placement-deletions/:undoId/undo` 可独立撤销任一尚未使用的删除记录；`POST /api/v1/notes/:id/restore` 会找到该回收站笔记最近一次仍可用的删除记录并执行相同恢复，返回 `{ undoId }`。若原父位置已不存在，则恢复到固定根节点。`DELETE /api/v1/notes/:id/permanent` 的响应包含本次永久删除后已无引用附件的 `attachmentStorageKeys`，附件存储适配器应使用这些键删除物理文件。`DELETE /api/v1/trash` 永久清空回收站中所有笔记，返回 `{ count, attachmentStorageKeys }`。

恢复 revision 使用 `POST /api/v1/notes/:noteId/revisions/:revisionId/restore`，请求体为 `{ "expectedVersion": number }`。它与普通正文保存使用相同的乐观并发控制：恢复前会把当前正文写为一条新 revision，再恢复目标正文、更新 FTS 并递增版本；版本过期时返回 `409 Conflict`。

受保护笔记的响应形状不同：`GET /api/v1/notes/:id` 与 `GET /api/v1/trash/:id` 在 `isProtected=true` 时返回 `title=""`、`content=null`，并额外提供 `contentCiphertext`（服务端从 `content_data` 解码 `ciphertext-v1` 后原样返回密文，由客户端用本地派生密钥解密）。`GET /api/v1/tree` 仍包含受保护笔记的位置，但标题为空，由前端在解锁后本地解密显示。受保护笔记不创建 revision，因此 `GET /api/v1/notes/:id/revisions` 返回空数组。完整加密模型见 [auth-and-sync.md](auth-and-sync.md#4-受保护笔记端到端加密)。

代码笔记响应中的 `content` 为原始源码字符串。更新源码使用 `code`，更新高亮语言使用 `codeLanguage`。仅切换语言时可以省略 `code`。类型转换会保存原正文修订。代码转富文本时生成带语言属性的单个代码块。富文本转代码时保留段落换行，单个代码块的语言用于高亮，图片和富文本格式不写入源码。

普通笔记的响应中 `content` 字段是服务端从 `content_data` 按 `content_codec`（`identity` 或 `zstd-v1`）解码后再 `JSON.parse` 得到的 Tiptap JSON 对象；`content_codec` 与 `content_size` 不暴露在 REST 响应中，仅在增量同步的变更记录 `data` 字段里随 `contentData` 一并传输。

## 1.1 设备管理与认证

独立服务始终启用；认证与配对流程的信任模型见 [auth-and-sync.md](auth-and-sync.md#3-统一主密码模型)。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/health` | 公开。返回 `{ status, bootstrapped, requiresDeviceAuth, authInitialized }`。`authInitialized` 反映是否已设置主密码（即 `auth_srp_verifier` 是否存在）。 |
| `GET` | `/api/v1/ready` | 公开、不限速。负载均衡/编排器探活专用：SQLite `SELECT 1` 与附件目录可创建均通过时返回 `200 { status: "ok" }`；任一失败返回 `503 { status: "unavailable" }`，不暴露内部错误细节。 |
| `GET` | `/api/v1/auth/config` | 公开。返回认证参数。未初始化时返回 `{ initialized: false, protocolVersion, kdfVersion, pbkdf2Iterations }`；已初始化时返回 `{ initialized: true, protocolVersion, kdfVersion, pbkdf2Iterations, accessSalt, srpSalt, accessSecretContext, srpUsername }`。`accessSalt` 与 `srpSalt` 是公开的派生参数；`verifier` **永远不返回**，避免攻击者离线重放 SRP。 |
| `POST` | `/api/v1/devices/initialize` | 公开且仅可成功一次。客户端本地从主密码 + `accessSalt` 派生 `accessSecret`，再运行 SRP-6a 注册生成 `{ srpSalt, verifier }`；同时从**同一主密码**派生文件密钥并生成文件盐 + 文件 verifier（`fileSalt`、`fileVerifier`）。提交：`{ accessSalt, srpSalt, verifier, fileSalt, fileVerifier, label }`。服务端在**同一事务**中写入 SRP 认证记录（盐、验证器、协议/KDF 版本）**和**受保护会话文件记录（`protected_session_salt`、`protected_session_verifier`、`protected_session_timeout_ms` 默认 600 000），并清理旧的 `server_access_password_*` 遗留记录，然后返回第一台设备的 `{ deviceId, deviceToken }`。服务端不持有主密码，无法独立证明两套记录同源；官方客户端负责从同一主密码派生并原子提交它们。重复初始化返回 `409`。 |
| `POST` | `/api/v1/auth/login/challenge` | 公开。提交 `{ clientPublicEphemeral }`（客户端临时公钥）。服务端基于已保存的 `verifier` 生成一次性临时密钥对，返回 `{ challengeId, srpSalt, serverPublicEphemeral }`。`challengeId` 单次有效且短时存活；重放同一 `challengeId` 在 `verify` 阶段找不到任何记录。失败时不区分“未初始化”/“格式错误”/“verifier 损坏”，统一返回 `401`。 |
| `POST` | `/api/v1/auth/login/verify` | 公开。提交 `{ challengeId, clientPublicEphemeral, clientSessionProof, label }`。服务端派生共享会话密钥并校验 `clientSessionProof`：成功则签发新的 `{ deviceId, deviceToken, serverSessionProof }`；客户端**必须**用 `serverSessionProof` 执行互证以避免恶意服务端。失败统一返回 `401`，且与 `challenge` 端点共享同一来源 IP 的失败计数：连续失败 5 次后暂停该 IP 登录 30 秒，期间返回 `429`。 |
| `POST` | `/api/v1/devices/pair` | 公开。提交 `{ pairingToken, label }` 消费一次性配对令牌，返回 `{ deviceId, deviceToken }`（`deviceToken` 仅此一次可见）。 |
| `GET` | `/api/v1/devices` | 需设备令牌。列出已配对设备（不含令牌哈希）。 |
| `GET` | `/api/v1/devices/me` | 需设备令牌。返回当前令牌对应的设备。 |
| `POST` | `/api/v1/devices/pairing-token` | 需设备令牌。签发新的配对令牌，供另一台设备配对。 |
| `DELETE` | `/api/v1/devices/:id` | 需设备令牌。撤销指定设备，令牌立即失效。 |
| `POST` | `/api/v1/devices/revoke-all` | 需设备令牌。撤销除当前设备外的全部设备，返回撤销数量。注意：主密码改密端点（见下文）调用的是内部 `revokeAll`，会**连同当前设备一并撤销**，强制所有客户端用新主密码重新认证。 |

主密码长度限制为 8–64 个 UTF-16 代码单元（`MIN_MASTER_PASSWORD_LENGTH` / `MAX_MASTER_PASSWORD_LENGTH`），在客户端派生 `accessSecret` 与 `fileKey` 时分别校验。服务端**只保存**：`accessSalt`、`srpSalt`、SRP-6a `verifier`、协议版本（`auth_protocol_version`，当前 `srp6a-v1`）、KDF 版本（`auth_kdf_version`，当前 `pbkdf2-sha256-v1`）、PBKDF2 迭代次数（`auth_pbkdf2_iterations`，600 000）以及上下文/用户名常量。**绝不保存**：主密码明文、派生得到的 `fileKey`、`accessSecret`、可直接重放的固定哈希或 `deviceToken` 明文——`deviceToken` 仅在签发时返回一次，服务端内存中只保留其 `sha256` 哈希。

设备令牌仅在服务器进程内存中存活，**不持久化**；服务器重启后全部失效，客户端需再次用主密码走 SRP 登录取得新令牌。此外，设备令牌采用固定的 **5 天滑动闲置超时**（`DEVICE_TOKEN_IDLE_TIMEOUT_MS = 5 * 24 * 60 * 60 * 1000`）：每次成功调用受保护端点会刷新 `lastActiveAt`；超过 5 天未活动的令牌会在下一次校验时被立即删除并返回 `401`，记录同时被回收。该超时不可配置。

认证相关错误码映射：

| 状态码 | `code` / `message` | 触发场景 | 备注 |
| --- | --- | --- | --- |
| `400` | `clientPublicEphemeral is required` 等 | `challenge` / `verify` / `initialize` 缺字段 | 请求体校验失败 |
| `401` | `Authentication failed` | SRP 校验失败、verifier 损坏、challengeId 重放/过期、未初始化时尝试登录 | **故意不区分原因**，避免泄露用户枚举或 verifier 状态 |
| `401` | `Missing device token` / `Invalid device token` | 受保护端点缺失或无效 `Bearer` 令牌 | 无效令牌包括 5 天闲置超时被回收的记录 |
| `403` | `Device auth is not enabled on this server` | 形态 A 未启用设备认证时调用 `/auth/*` | 形态 B 不会触发 |
| `409` | `Master password is already configured` | 重复 `initialize` | 一次性初始化保护 |
| `401` | `Authentication failed` | 未初始化时调用 `challenge` | 与其他登录失败统一，初始化状态应通过 `/auth/config` 获取 |
| `429` | `Too many failed login attempts; try again later` | 同一来源 IP 连续失败 5 次 | 暂停 30 秒，期间 `challenge` 与 `verify` 均返回 `429` |

## 1.2 增量同步

维护策略端点：`GET /api/v1/maintenance/retention` 返回 `{ revisionLimit, trashRetentionMs, attachmentRetentionMs }`；`PUT` 接收同一完整结构并持久化。修订上限为 `-1` 或非负整数，时长为非负整数毫秒，非法请求返回 400。

完整快照返回 `authoritative: true` 及 `generation` 压缩代次。协议 2 客户端通过 `X-Ygdria-Sync-Protocol: 2` 声明支持缺席对账。本地副本在完整快照应用后调用 `POST /api/v1/sync/reconcile`，请求 `{ peerId, presentIds, recoverySuffix, generation }`，其中 `presentIds` 是完整快照的非删除笔记标识，最多 100000 个，响应 `{ removed, recovered }`。`recovered` 是离线修改或未确认创建恢复后的新笔记标识，同一代次重试不重复复制。已认证远端设备无法调用本地对账接口（403）。本地接收远端变更时，可在 `/sync/push` 中携带 `sourcePeer` 记录对象来源。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/sync/changes?cursor=&limit=&maxBytes=&metadataOnly=&peerId=` | 拉取自 `cursor` 之后的变更记录；`limit` 1–500（默认 200），`maxBytes` 64 KiB–16 MiB（默认 4 MiB）控制响应大小上限，`metadataOnly=1` 时不返回笔记正文，`peerId` 用于刷新存活时间与重基线检查；返回 `{ cursor, hasMore, changes, maxChangeId, stats: { serializedBytes, returnedEntities, coalescedChanges } }`。 |
| `POST` | `/api/v1/sync/push` | 提交变更列表 `{ changes: [...], peerId? }`；按 last-write-wins 合并，返回 `{ applied, rejected }`。`rejected` 为本地记录较新而被拒绝的变更列表，元素为 `{ entityType, entityId, localUpdatedAt, localVersion }`。 |
| `POST` | `/api/v1/sync/advance` | 提交 `{ peerId, cursor, snapshotSession?, receipt? }` 推进游标。`snapshotSession` 确认完整快照并释放缓存。已认证设备会收到 `receipt`，再次确认同一位置时可提交该值以恢复增量同步。 |
| `GET` | `/api/v1/sync/cursor?peerId=` | 读取指定 peer 的游标 `{ peerId, lastAdvanceId, advancedAt, lastActiveAt }`；不存在时 `lastAdvanceId: 0`。gated peer（需重基线）返回 `SYNC_REBASELINE_REQUIRED` 错误。 |
| `GET`          | `/api/v1/sync/snapshot?cursor=&limit=&metadataOnly=&peerId=&session=` | 全量状态快照，作为增量日志被修剪后的兜底基线；按 `cursor` 分页（`limit` 1–500，默认 200），`metadataOnly=1` 时仅返回元数据不含实体正文，`peerId` 刷新存活时间，`session` 为 UUID 用于跨页缓存；续页会话失效返回 `409 SYNC_SNAPSHOT_EXPIRED`，必须从第一页重新开始；返回 `{ cursor, hasMore, changes, maxChangeId }`。 |
| `GET`          | `/api/v1/sync/notes/:id/content?hash=&session=` | 拉取单条笔记正文（同步专用）；`hash` 命中不一致时返回 `404`。可选 `session` 从快照会话读取固定版本（用于快照批量正文超限后的单条兜底）：会话失效返回 `409 SYNC_SNAPSHOT_EXPIRED`，会话内版本缺失返回 `404`，均不回退实时库。返回 `{ contentData(base64), contentCodec, contentSize, contentHash, plainText }`。 |
| `GET`          | `/api/v1/sync/notes/:id/content/blob` | 支持 `Range` 分块下载笔记正文（`206` + `ETag` + `Content-Range`），用于大正文；响应头含 `X-Content-Codec`、`X-Content-Size`、`X-Content-Hash`。 |
| `POST`         | `/api/v1/sync/notes/content/batch`    | 批量拉取多条笔记正文；请求体 `{ ids: string[], hashes: string[], session? }`，`ids` 与 `hashes` 一一对应，单次最多 100 条、响应总大小上限 16 MiB；指定 `session` 时只取该快照内容，会话失效返回 `409 SYNC_SNAPSHOT_EXPIRED`，不回退实时库。 |
| `POST`         | `/api/v1/sync/rebuild`                 | 为新初始化的 peer 重建同步基线（用于迁移到增量日志已被修剪的空白服务器）；无请求体，返回基线游标信息。 |

以上同步端点（含 `snapshot` / `notes/:id/content` / `rebuild`）均属于受保护 API（需设备令牌）。变更记录结构为 `{ changeId, entityType, entityId, changeKind, createdAt, data }`，`entityType` 覆盖 `note` / `placement` / `placement-order` / `revision` / `attachment` / `setting`；`changeKind` 为 `created` / `updated` / `deleted`；`data` 在删除时为 `null`，否则为实体快照。对 `note` 而言，无正文的 `deleted` 仅出现在实体已被永久清理之后；仍在回收站中的笔记以 `updated` + 完整状态（含 `deletedAt`）传输。附件文件二进制**不进变更日志**，客户端根据 `attachment.data.contentHash` 调用 `GET /api/v1/attachments/by-hash/:hash` 下载、`POST /api/v1/attachments/by-hash/:hash` 上传，按哈希去重。

`push` 按 `updatedAt` / `createdAt` 时间戳逐记录合并；同一时间戳冲突时按确定性 JSON 序列化顺序选择。永久删除由 `sync_change_log` 的 `deleted` 事件表示，协议 2 完整快照以笔记缺席表示删除；v21 起不保留墓碑。**敏感设置不参与同步**：`auth_*`、`protected_session_*`、`server_access_password_*` 前缀的 settings 键既不出现在 `/sync/changes` 的返回中，也无法通过 `/sync/push` 修改——这些键只能通过 `/devices/initialize`、`/protected-session/setup`、`/protected-session/change-password` 等专用端点变更。这避免任何已认证设备通过同步通道覆盖认证材料导致账户接管。

每个 peer 在 `sync_cursors` 表中维护独立的游标记录，游标为 `0` 表示无历史同步。客户端首次同步从快照建立基线。重新认证后，服务端仍会检查旧游标所在的日志区间。

当增量变更日志因过期被 `pruneChangeLog` 修剪、无法从旧游标补拉时，`GET /api/v1/sync/snapshot` 提供全量状态快照作为兜底基线（按 `cursor` 分页，可选 `metadataOnly` 仅取元数据）。协议 2 快照不发送永久删除墓碑，客户端根据笔记缺席执行对账；迁移到一处增量日志已被清空的空白服务器时，客户端应先调用 `POST /api/v1/sync/rebuild` 重建基线游标，再从 `0` 重新拉取。

## 1.3 健康检查与就绪探针

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/health` | 公开、不限速。返回 `{ status, bootstrapped, requiresDeviceAuth, authInitialized }`。`authInitialized` 反映是否已设置主密码。 |
| `GET` | `/api/v1/ready` | 公开、不限速，供负载均衡/编排器探活。SQLite `SELECT 1` 与附件目录可创建均通过时返回 `200 { status: "ok" }`；否则 `503 { status: "unavailable" }`，**不暴露内部错误细节**。 |

## 2. ETAPI

ETAPI 面向本机 AI、导入导出、自动化和外部脚本。桌面开关授权后，它支持层级、笔记、搜索、tag、创建、更新、删除和 placement 移动；完整契约和示例见 [ETAPI：AI 与外部自动化](etapi.md)。正文兼容接口：

```text
GET /etapi/notes/:id/content?format=markdown   默认
GET /etapi/notes/:id/content?format=json
GET /etapi/notes/:id/content?format=html
PUT /etapi/notes/:id/content
```

`PUT` 的 `Content-Type: text/markdown` 会走：Markdown 解析 → Tiptap JSON Schema → 纯文本提取 → 修订 + FTS 更新。`Content-Type: application/json` 接受经过校验的 Tiptap JSON。

### 客户端笔记树归档

多篇笔记导出为 Markdown ZIP 或 HTML ZIP 时，压缩包中的 `!!!ygdria.json` 保存原生笔记树。
JSON 导出直接使用同一格式。导入完整 ZIP 时优先读取这份清单，修改包内的 Markdown
或 HTML 页面不会改变导入的正文。单篇 Markdown 或 HTML 下载只提供对应格式的文件。
需要保留单篇笔记的原生结构时可选 JSON。

- `format: "ygdria"`、`version: 1` 标识归档格式。`entries` 按树中顺序保存位置、父位置、笔记 ID、
  标题、类型、正文、代码语言及可用的创建和修改时间。富文本使用 Tiptap JSON。归档不包含标签和修订历史。
- 导入时创建新的笔记与位置。同一笔记的多个位置共享正文。引用目标在导入范围内时，
  `noteReference` 使用新 ID，范围外的目标保留原 ID。目标库缺少范围外笔记时，原引用无法打开。
- `assets` 记录正文图片引用的本地附件。ZIP 将图片保存到 `!!!assets/<附件文件名>`，
  Markdown 和 HTML 按所在目录使用相对路径。多个位置引用同一附件时只写入一份。
  文件名中的路径分隔符和非法字符替换为下划线，重名时在扩展名前依次添加 `-2`、`-3`。
  清单的 `path` 记录 ZIP 内路径，`filename` 保留附件原名，重新导入时使用原名。
  旧版清单没有 `path` 时按 `!!!assets/<id>` 读取。JSON 使用 Base64。
  导入时校验 SHA-256，上传后重写图片地址。缺少源附件记录时，清单标记 `missing: true`，
  保留原地址和图片属性。单个附件上传失败时，导入结果列出失败文件，正文保留该图片原地址，
  其他附件和正文继续写入。外部图片保留 URL。受保护笔记在会话锁定时跳过，
  解锁后导出明文及创建、修改时间。
- `POST /api/v1/notes` 可传 `importedDates`，包含 ISO 8601 UTC 字符串 `createdAt` 和 `updatedAt`。
  富文本先创建空笔记以分配 ID，保留原创建时间。空笔记的修改时间默认使用原创建时间。
  如果源笔记两项时间相同，空笔记的修改时间临时提前 1 毫秒，正文写入后恢复原值。首次
  `PATCH /api/v1/notes/:id` 写入正文时传入 `expectedVersion` 和 `importedUpdatedAt`。
  仅当空笔记版本为 1、原修改时间晚于当前记录时间且未超过服务端时间时才恢复该修改时间。
  同步仍按严格递增的修改时间判定先后，后续编辑使用服务端时间。

没有原生清单的旧版 Markdown ZIP 通过 `!!!meta.json` 恢复目录。
清单包含原笔记 ID 时可映射树内引用。缺少原笔记 ID 的旧版 Markdown ZIP 和 JSON
保留正文中的原引用，无法根据位置 ID 推断引用目标。
旧版 Ygdria 文件会保留正文首个一级标题，并按导出时的双星号标记恢复紧接中文标点的粗体。
当前导出遇到可能与相邻文字混淆的强调分隔符时使用 HTML，列表下直接保存的文本按列表项输出。普通 ZIP
按子目录及 Markdown 文件创建笔记。相对图片引用会上传为附件，并改写为
`/api/v1/attachments/:id`。附件写入使用 `POST /api/v1/attachments/by-hash/:hash`，
`GET /api/v1/attachments/:id` 返回附件字节流。

## 3. Markdown 约定

正文内部不是 Markdown，而是 Tiptap/ProseMirror JSON。Markdown 是可迁移交换格式。

- 笔记引用：`[[note:NOTE_ID|显示标题]]`
- 预留嵌入：`![[note:NOTE_ID]]`
- YAML Front Matter 映射到属性，而不是正文段落。
- 普通表格使用 GFM；合并单元格、列宽、多段正文、特殊单元格布局等不能稳定通过 GFM 往返的表格使用完整 HTML `<table>/<tr>/<th>/<td>`，保留 `colspan`、`rowspan` 与 `data-colwidth` 并产生转换提示。导入时还原表格结构，不把表格内容压成纯文本。
- 外链保留目标地址、显示文字及标题；粗体、斜体、删除线、行内代码、任务勾选、列表层级和起始序号、引用、显式换行、图片标题和公式均参与往返转换。普通文字中的 Markdown 元字符会转义，代码中的公式和内部链接语法保持字面内容。
- 下划线、遮盖、字色、字号、高亮、段落对齐及可能产生 Markdown 分隔符歧义的组合格式使用可编辑 HTML 保留；图片尺寸也使用 HTML 属性。HTML 导入仅映射受支持的节点、格式和属性，不执行脚本、不载入资源或保留事件处理器。
- 源码视图遇到 HTML 保留格式或不支持的格式时显示本地化提示。转换返回的 `warnings` 记录无法保留的格式或表格 HTML 回退；不承诺任意第三方 HTML/CSS 无损。
- 围栏代码导入延续去除末尾空行的既有规则；原生代码块含有需要保留的末尾换行时，导出为 `<pre><code>`，避免源码往返时被该规则裁剪。数据权威始终为 Tiptap JSON，无需数据库迁移。

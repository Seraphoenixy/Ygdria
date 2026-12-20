# 认证、受保护笔记与同步

同步历史压缩后，远端同步请求需要携带 `X-Ygdria-Sync-Protocol: 2`。旧协议返回 426；未知设备和被重置设备在完整快照被服务端交付并确认前，不能提交增量写入或任意推进游标。客户端明确永久删除时立即清除兼容墓碑，删除事件保留在变更日志；后续设备通过协议 2 权威快照的缺席笔记完成对账。

协议 2 本地客户端记录远端笔记来源。完整快照缺席的已同步笔记会被移除；若缺席笔记还有待上传修改，先以新标识复制正文、保护状态和修订，再删除旧标识。未上传的新笔记保留原标识；基线压缩后，缺席且未确认的创建也按压缩代次复制，避免“上传成功但确认丢失”的旧标识重新进入远端。附件仍由引用检测决定是否删除。

本页集中说明身份认证、设备凭据、受保护笔记的端到端加密模型，以及多实例/多端访问时的同步机制。相关端点见 [API 与内容格式](api.md)；环境变量与初始化操作见 [运行与维护](operations.md)。

## 1. 两种运行形态

Ygdria 的认证策略取决于运行形态，二者使用同一份 `buildApp` 代码，仅由启动参数区分：

| 形态 | 入口 | 监听 | 设备认证 | 设备凭据存储 |
| --- | --- | --- | --- | --- |
| A：桌面内嵌服务 | `apps/desktop/src/main.ts` 启动 Fastify | loopback 端口（默认 4318） | 关闭（`enableDeviceAuth` 未传） | 远端服务器凭据由主进程持有，经 Electron `safeStorage` 加密落盘；渲染进程只通过 IPC 间接访问 |
| 形态 B：独立服务器 | `apps/server/src/index.ts` | `127.0.0.1:PORT`；远端部署需反向代理 HTTPS | **始终开启**（`index.ts` 硬编码 `enableDeviceAuth: true`） | 内存，不持久化 |

形态 A 是默认形态：桌面主进程在同一进程内启动 Fastify，Renderer 通过 `contextIsolation` + `sandbox` 访问本地 API，数据库文件位于用户应用数据目录。形态 A 不需要设备令牌；Renderer 使用每次启动生成的桌面私有本地令牌访问 API，本机外部工具由独立开关控制 ETAPI；受保护笔记的主密码此时只保护"文件密钥"，不绑定服务端登录。

形态 B 用于多端共享同一知识库：手机、远程浏览器或第二台桌面连接到一个常驻服务器进程。此时设备认证始终启用，并应经反向代理对外仅暴露 HTTPS。

### 1.1 桌面端远端代理（形态 A → 形态 B 同步）

桌面端把本地知识库与形态 B 服务器同步时，**渲染进程绝不直接请求远端**。所有远端调用由 Electron 主进程代理：

```text
渲染进程 (React UI)
  │ IPC：ygdria:remote:{status,configure,disconnect,test,request}
  │ （请求中不含 deviceToken）
  ▼
Electron 主进程
  ├─ 持有 serverUrl + deviceToken（safeStorage 加密落盘）
  ├─ 路径白名单（13 条精确前缀，拒绝任意 URL）
  ├─ 强制 HTTPS、redirect: 'error'（禁止重定向，防止 origin 跳变）
  ├─ 注入 Authorization: Bearer <deviceToken>
  ├─ SSRF 防护：解析后 origin 必须与配置的 serverUrl 一致
  └─ 拦截 /devices/initialize 与 /auth/login/verify 响应中的 deviceToken
     → 直接写入 safeStorage，返回脱敏响应给渲染进程
  │ Node fetch（不受浏览器 CORS 限制）
  ▼
HTTPS 远端服务（形态 B）
```

该架构的安全意义：

- **CSP 无需放宽**：渲染进程只与 `127.0.0.1:4318` 同源通信，`connect-src 'self'` 继续生效，缩小 XSS 后的外传通道。
- **远端服务器无需为桌面端开 CORS 例外**：主进程的 Node fetch 不受浏览器 CORS 约束；服务端 CORS 白名单只保留 `origin` 自身。
- **deviceToken 永不进入渲染进程**：主进程在 IPC 内部拦截 `initialize` / `verify` 响应，把 token 写入 safeStorage，只把脱敏后的对象回传给渲染进程。渲染进程的 `RemoteProxyClient.setDeviceToken()` 是空操作。
- **SSRF 防护**：IPC 只接受路径白名单（认证、同步、附件按哈希上传/下载），禁止任意 URL；解析后的 origin 必须与用户确认的 serverUrl 一致；`redirect: 'error'` 阻断 origin 跳变。

浏览器模式（非 Electron）仍使用直接的 `YgdriaClient`：此时浏览器页面与服务器同源，CSP `connect-src 'self'` 允许请求，deviceToken 保存在 `sessionStorage`。

## 2. 认证机制

服务端有两个独立、可叠加的认证层，按请求顺序执行：

### 2.1 本地令牌（`X-Ygdria-Local-Token`）

- 由 `buildApp({ localToken })` 传入；为空时不校验。
- 桌面内嵌服务每次启动生成随机令牌，仅交给 Renderer，不交给外部工具。
- `/api/*` 的非 `OPTIONS` 请求必须携带该头，否则返回 `401`；静态资源公开，`/etapi/*` 由本机访问开关单独控制。
- 它是共享密钥，不区分设备，适合单用户本机或开发场景。

### 2.2 设备凭据（`Authorization: Bearer <deviceToken>`）

仅当 `enableDeviceAuth` 为真时启用（形态 B 始终为真）。特点：

- **内存存储，不持久化**：服务器重启后所有设备令牌失效，需要重新登录或配对。这是刻意设计——保证设备凭据绝不进入数据库同步路径，避免一份库被复制后旧令牌仍然有效。
- **只保留 `sha256(token)`**：明文 `deviceToken` 和 `pairingToken` 仅在签发时返回一次，之后不再存储。
- **5 天滑动空闲超时**（`DEVICE_TOKEN_IDLE_TIMEOUT_MS`，固定不可配置）：每次认证请求刷新 `lastActiveAt`；超过 5 天未使用的令牌在下次校验时被删除并返回 `401`。
- 静态资源与 SPA 壳始终公开；`/api/*` 与 `/etapi/*` 受保护。`/api/*` 只接受设备令牌；`/etapi/*` 由桌面本机外部访问开关控制，不使用设备或单独访问令牌。
- 公开路径白名单：`/api/v1/health`、`/api/v1/auth/config`、`/api/v1/devices/initialize`、`/api/v1/auth/login/challenge`、`/api/v1/auth/login/verify`、`/api/v1/devices/pair`。
- 校验通过后把 `device` 挂到请求对象上，供 `/api/v1/devices/me` 等端点读取。

设备凭据不与数据库绑定，因此它不是"用户账户"：它只授权某台设备在当前服务器进程生命周期内（且 5 天内有活动）访问该库。

### 2.3 本机外部访问开关

桌面设置用 `GET/PATCH /api/v1/etapi/access` 管理唯一的 enabled 状态，默认关闭，保存到桌面私有 `etapi-access.json`，不参与笔记同步或数据库备份。管理接口继续受桌面私有凭据和既有设备认证保护。开启后，本机原生工具通过 `X-Ygdria-External-Access: 1` 调用 `/etapi/*`；服务端检查实际 loopback socket、loopback Host，拒绝浏览器 Origin / Sec-Fetch-Site。开关不暴露桌面 API，不允许读取受保护笔记，也不改变笔记保存的乐观并发机制。关闭立即阻止后续外部请求；旧令牌管理接口和会话文件不再使用。详见 [ETAPI](etapi.md)。

## 3. 统一主密码模型

形态 B 采用**单一主密码**驱动两条独立的派生路径，二者用各自的随机盐和域分离串，杜绝密钥复用：

```
主密码（永不离开客户端）
   ├─ PBKDF2(password, fileSalt)              → AES-256-GCM 文件密钥（加密受保护笔记）
   └─ PBKDF2(password, accessSalt, ACCESS_SECRET_CONTEXT) → accessSecret
                                                              └─ 作为 SRP-6a 的密码进行注册/登录
```

- 主密码、文件密钥、accessSecret **永不离开客户端**。
- 服务端只存两个盐、SRP 验证器（verifier）和 KDF/协议版本元数据，永不存主密码、文件密钥、accessSecret 或静态哈希。
- 认证是 PAKE（SRP-6a）挑战-响应，无可重放材料在网络中传输。
- 常量：`SRP_USERNAME="ygdria"`、`ACCESS_SECRET_CONTEXT="ygdria/v1/access-secret"`、`MASTER_PASSWORD_PBKDF2_ITERATIONS=600000`、`DERIVED_KEY_BITS=256`、`SALT_BYTES=16`、主密码长度 8–64（UTF-16 码元）。
- 协议/KDF 版本（`AUTH_PROTOCOL_VERSION="srp6a-v1"`、`KDF_VERSION="pbkdf2-sha256-v1"`）持久化到 settings，支持未来迁移。

### 3.1 首次初始化（第一台设备）

`POST /api/v1/devices/initialize`（公开，但仅在尚未初始化时可用）：

1. 客户端从主密码派生 accessSecret 与文件密钥，生成 `accessSalt`、`srpSalt`、SRP `verifier`，以及文件密钥的 `fileSalt`、`fileVerifier`。
2. 一次性提交 `{ accessSalt, srpSalt, verifier, fileSalt, fileVerifier, label }`。
3. 服务端在**单个事务**内写入 SRP 认证记录与受保护会话文件记录——二者要么一起落库，要么一起回滚，用户没有机会设置发散的文件密码。
4. 成功后签发第一台设备的 `{ deviceId, deviceToken }`。
5. 同时清除任何遗留的"独立服务访问密码"旧记录（`server_access_password_salt/hash`），避免陈旧哈希残留。

### 3.2 后续设备登录（SRP-6a）

已初始化后，新设备用主密码经 SRP-6a 登录：

```
客户端                                   服务端
  │  POST /auth/login/challenge             │
  │  { clientPublicEphemeral }              │
  │ ─────────────────────────────────────►  │  生成 serverEphemeral
  │                                          │  存 challengeId → serverSecret（5 分钟 TTL，一次性）
  │  ◄───────────────────────────────────── │  { challengeId, srpSalt, serverPublicEphemeral }
  │  本地用 accessSecret 派生会话与证明      │
  │  POST /auth/login/verify                │
  │  { challengeId, clientPublicEphemeral,  │
  │    clientSessionProof, label }          │
  │ ─────────────────────────────────────►  │  deriveSession 校验客户端证明
  │                                          │  消费 challengeId（无论成败）
  │                                          │  签发 { deviceId, deviceToken }
  │  ◄───────────────────────────────────── │  { deviceId, deviceToken, serverSessionProof }
  │  客户端必须验证 serverSessionProof（相互认证）
```

要点：

- `challengeId` 是一次性的：消费后即从内存删除，重放找不到记录。
- 服务端对"未初始化""verifier 损坏""密码错误"统一返回 `401 Authentication failed`，不泄露认证状态；只有 `/auth/config` 显式暴露 `initialized` 供 UI 决定是"设置主密码"还是"登录"。
- **登录失败节流**：同一 IP 5 次失败后冷却 30 秒（`accessLoginFailures` 内存表），抑制在线穷举与 SRP 计算负载。

### 3.3 配对令牌流程（无需主密码）

已登录设备可为另一台设备签发一次性配对令牌（例如桌面展示二维码、手机扫描）：

```
已配对设备：POST /devices/pairing-token  (Bearer <deviceToken>)
           => { pairingToken, expiresAt }   # 默认 5 分钟 TTL

新设备：    POST /devices/pair  { pairingToken, label }
           => { deviceId, deviceToken }     # deviceToken 仅此一次可见
```

配对令牌用过即失效，过期也会被清除。`/devices/pair` 同时也是公开白名单端点，因此无主密码的设备也能凭配对令牌加入。

### 3.4 撤销与主密码变更

- `DELETE /api/v1/devices/:id` 撤销单个设备；`POST /api/v1/devices/revoke-all` 撤销除当前设备外的全部设备。撤销即时生效。
- **主密码变更**（`POST /api/v1/protected-session/change-password`）：客户端用旧密码解密全部受保护笔记，用新密码重新加密，连同新的文件盐/校验值和新的 SRP 记录在**单事务**内提交。任一笔记版本冲突则整体回滚，文件密钥与服务访问密码保持一致，绝不出现"文件密码改了、访问密码没改"。成功后 `devices.revokeAll()` 作废所有现有令牌，每台客户端必须用新主密码重新登录。
- **改主密码的步进认证（step-up）**：在设备认证模式（形态 B）下，`change-password` 除新的 SRP 记录（`auth` 字段）外，**还必须携带 `reauthToken`**——即由最近一次 SRP `login/verify` 签发的 5 分钟有效令牌（与 `clear` 端点同款校验）。缺失/无效/过期的 `reauthToken` 将返回 401。本地桌面模式（形态 A，`enableDeviceAuth=false`）不受此限，与 `clear` 完全一致。前端在提交改密码前会先用*当前*主密码走一次 SRP `login/verify` 获取 `reauthToken`，从而确保"改主密码"这一账户接管级操作必须由持有主密码者本人发起。

## 4. 受保护笔记：端到端加密

受保护笔记让单条笔记的正文对服务器不可见。加密完全在客户端完成，服务器只保存密文和校验信息。

客户端加密的笔记载荷包含 `title`、`content` 和 `propertiesJson`。代码笔记的 `content` 是源码字符串，`propertiesJson` 保存 `codeLanguage` 和标签。读取旧密文时，若载荷缺少 `propertiesJson`，客户端会从顶层 `codeLanguage` 恢复语言。解除保护时，客户端将这些属性与正文一起写回。

### 4.1 密码与密钥

- 主密码永不离开客户端，也不参与任何 API 请求（SRP 用的是 accessSecret，不是主密码本身）。
- 客户端用 PBKDF2-SHA256（600 000 次迭代，16 字节随机盐）派生 AES-256-GCM 文件密钥；派生密钥标记为 `non-extractable`，无法导出。
- 派生密钥只存在于客户端内存，**从不持久化**；锁定时立即销毁。
- 校验值（verifier）：用派生密钥加密固定明文，得到一段密文。服务端存这段密文，用于解锁时验证密码是否正确——而无需把密码或密钥送到服务端。

### 4.2 服务端存储

启用保护后，`notes` 行被改写为：

| 字段 | 值 |
| --- | --- |
| `title` | `""`（空） |
| `content_data` | 客户端产生的密文字符串 `v1.{base64url(iv)}.{base64url(tag)}.{base64url(ciphertext)}` 的 UTF-8 字节 |
| `content_codec` | `ciphertext-v1`（密文永不压缩） |
| `content_hash` | 密文的 SHA-256 |
| `plain_text` | `""`（空，确保不出现在搜索投影） |
| `properties_json` | `"{}"` |
| `is_protected` | `1` |

启用前服务端设置 `PRAGMA secure_delete=ON`，删除该笔记在 `notes_fts` 中的投影与全部 revision 历史旧密文版本，事务提交后执行 `VACUUM` + WAL checkpoint 以回收明文页。读取时服务端原样返回 `contentCiphertext`，不解密。受保护笔记不进 FTS、不进 history、不进归档列表；树结构仍保留其位置（标题显示为空，由前端在解锁后本地解密显示）。

### 4.3 受保护会话

受保护会话是客户端的内存状态：

- **配置**：首次初始化（`/devices/initialize`）或 `setup` 时写入 `protected_session_salt`、`protected_session_verifier`、`protected_session_timeout_ms`。
- **默认超时 10 分钟**（`DEFAULT_PROTECTED_SESSION_TIMEOUT_MS = 10*60*1000`），最小 1 分钟，`0` 不被允许（PATCH/校验强制 `>= 60000`）。
- **解锁**：从服务端读取 `salt` 与 `verifier`，本地派生密钥并尝试解密校验值；成功则密钥进入内存。
- **自动锁定**：闲置超过 `timeoutMs` 自动销毁密钥。
- **清除**（`/protected-session/clear`）：删除三个会话配置键，但**不会**自动解密已加密的笔记——已加密笔记仍保留密文，需要用原密码解锁后才能关闭保护。

在形态 B 下，`setup` 与 `change-password` 必须同时提交新的 SRP 记录（`auth` 字段），保证文件密钥与服务访问凭据统一迁移；`setup` 替换 SRP 记录后会 `devices.revokeAll()`。

### 4.4 信任边界

- 服务器、数据库管理员和数据库副本持有者**看不到**受保护笔记的明文、标题或纯文本。
- 保护是"单笔记级"而非"整库级"：未启用保护的笔记仍以明文存于数据库。
- 丢失主密码即丢失明文；服务端没有任何可恢复密文的途径。

## 5. 同步机制

Ygdria 提供**基于游标的增量同步**，不是 CRDT，也不做细粒度多人实时协作。同步以"按游标拉取增量 → 推送本地变更 → 推进游标"为单位，适合定期备份、设备间搬运或多端合并：

| 端点 | 用途 |
| --- | --- |
| `GET /api/v1/sync/changes?cursor=&limit=&maxBytes=&metadataOnly=&peerId=` | 拉取自 `cursor` 之后的增量变更记录，返回 `{ cursor, hasMore, changes, maxChangeId, stats }`。 |
| `POST /api/v1/sync/push` | 把客户端的变更列表推送到服务端，按 last-write-wins 时间戳合并；返回 `{ applied, rejected }`。 |
| `POST /api/v1/sync/advance` | 推进指定 peer 的游标到给定值。 |
| `GET /api/v1/sync/cursor?peerId=` | 读取指定 peer 的当前游标（不存在时返回 `lastAdvanceId: 0`）。 |
| `GET /api/v1/sync/snapshot?cursor=&limit=&metadataOnly=&peerId=&session=` | 全量状态快照，作为增量日志被修剪后的兜底基线。 |
| `GET /api/v1/sync/notes/:id/content?hash=` | 单条笔记正文拉取（同步专用，hash 不一致返回 404）。 |
| `POST /api/v1/sync/notes/content/batch` | 批量拉取多条笔记正文，单次最多 100 条、上限 16 MiB。 |
| `POST /api/v1/sync/rebuild` | 为新初始化的 peer 重建同步基线。 |

以上端点完整说明见 api.md §1.2。

### 5.1 变更日志与游标

- 服务端在 `sync_change_log` 表中按自增 `id` 有序记录每次实体变更（`entityType` / `entityId` / `changeKind` / `createdAt` / `sourceKey`）。每条 mutation（创建/更新/删除）写一行；删除事件是唯一的永久删除凭证，不再额外保留墓碑。`POST /api/v1/sync/push` 会记录推送方 `sourceKey`，`GET /api/v1/sync/changes` 携带 `peerId` 时自动跳过该来源自身的最新变更，并在末尾无其他设备变更时直接将 `cursor` 快进至 `maxChangeId`，避免客户端回拉自己刚上传的内容。
- 每个 peer 在 `sync_cursors` 表中维护独立的游标行：`peerId → lastAdvanceId`。客户端分页拉取 `?cursor=N&limit=M`，服务端返回 `{ cursor, hasMore, changes, maxChangeId }`；客户端在成功应用后调用 `/sync/advance` 把游标推进到返回的 `cursor`。
- 客户端首次连接时先拉取快照。已建立的会话按游标增量拉取。服务端发现游标落在已裁剪的区间或超出日志高水位时返回 `SYNC_REBASELINE_REQUIRED`，设备重新登录后也适用。
- 设备确认游标后，服务端用数据库独立密钥对安装实例的 `peerId` 和游标签发 HMAC-SHA256 回执。客户端按远端地址和安装实例在本地保存最近一次回执。回执仅证明同步位置，所有远端请求仍需通过设备认证。
- 重启、重新登录或游标过期后，客户端先向 `/sync/advance` 提交原位置和回执。服务端验证通过且后续日志完整时，在当前设备名下恢复该位置。升级前没有回执的安装实例可凭原 UUID 和 v22 迁移前已确认的相同游标恢复。原设备的游标仍独立保存。
- 本地已写入新进度但远端尚未确认时，若新位置被拒绝，客户端先用回执确认旧位置，再补交新进度。需要重新验证基线且无法恢复位置时才下载快照。正在传输的快照会话保存在服务端内存中，服务端重启后未完成的快照仍需重新获取。
- 笔记处于编辑模式时，自动保存成功后仍允许增量同步，未保存的草稿和冲突按笔记隔离。首次下载基线和增量续传失败后的快照重建会推迟到退出编辑、草稿保存成功且冲突解除后。客户端在快照分页、写入和对账前复查状态，恢复时先重新验证游标。迁移到空服务器也要求退出编辑并完成保存。
- 客户端启动全量下载前复读本地入站游标。首次同步需确认游标仍缺失。已有游标时，仅远端 `/sync/advance` 返回 HTTP 409 且结构化错误码为 `SYNC_REBASELINE_REQUIRED` 才复核续传资格，复读后确认仍被拒绝才重建。编辑冲突、正文版本变化、批次上传或写入失败不直接触发快照。未确认的批次保留到下一轮增量同步。进度区分初始下载与续传被拒，数字为当前会话已取回的累计记录数。
- 冲突写入若被本地较新版本拒绝，该笔记加入当前入站批次阻塞集合，游标不得越过该记录。用户完成冲突裁决后，客户端记录一次已完成裁决，跳过已裁决的旧远端版本并继续完成基线或增量游标确认；本地选择作为新的出站变更在确认后上传。裁决标记仅在对应旧版本已被跳过且游标持久推进后清除。
- 客户端控制台记录基线开始或推迟时的触发原因、请求阶段、游标和阻塞条件。服务端拒绝增量请求时记录请求路径、拒绝原因、游标和变更日志边界。回执仅记录缺失或无效状态，日志不包含回执值、令牌或笔记正文。
- 桌面的 `in:<peer>` 跟踪远端的日志位置，`out:<peer>` 跟踪本地已上传的位置。只有后者参与本地日志裁剪，两者都保留以支持长时间离线。裁剪后日志高水位仍保持不变。

### 5.2 合并语义（LWW + 删除日志）

- **时钟仲裁**：LWW 依据各设备本地时钟，存在偏移风险。接收端在应用变更时，把声称比本机时间超前超过 `SYNC_MAX_CLOCK_SKEW_MS`（5 分钟）的时间戳钳制到「本机时间 + 容忍值」。正常设备不受影响；时钟跑快的设备无法铸出永久压制后续正常编辑的时间戳。钳制是确定性的，被钳制记录的重放仍然幂等。

- `push` 对每类实体按主键合并：保留 `updatedAt`（或 `createdAt`）更大者；时间戳相同时用确定性 JSON 序列化顺序打破平局。
- 永久删除由 `sync_change_log` 的 `deleted` 事件记录，同一事务立即清除 `sync_tombstones` 兼容行。v21 已移除墓碑写入触发器；维护任务也会清空旧版本遗留墓碑并推进压缩代次。
- `push` 按实体当前状态与 last-write-wins 时间戳合并；变更应用后写入对应删除事件。协议 2 完整快照以笔记缺席表示永久删除，由本地副本执行快照对账。
- 正文内链随笔记正文传输。接收端按正文重建 `note_links`，快照和增量同步只传输来源笔记。旧客户端发来的 `relation` 事件由接收端忽略。
- **敏感设置不参与同步**：`auth_*`、`protected_session_*`、`server_access_password_*` 前缀的 settings 键在 `writeSetting` / `deleteSetting` 时不写入变更日志；`/sync/changes` 不返回其值或墓碑；`/sync/push` 拒绝修改这些键。这避免任何已认证设备通过同步通道覆盖认证材料（否则可导致账户接管）。
- 附件文件二进制内容**不进变更日志**：变更日志只携带 `attachment` 的元数据（`contentHash` / `filename`）。客户端在同步时根据 `contentHash` 调用 `GET /api/v1/attachments/by-hash/:hash` 下载、`POST /api/v1/attachments/by-hash/:hash` 上传，按哈希去重。同一哈希的引用每批最多查询 64 个 ID，已存在的引用跳过传输。缺少文件时先上传一份内容，其余缺失引用通过 `reuse=1` 复用文件，最多并发 6 个请求。旧服务端未返回 `matchedIds` 时逐个检查。
- **永久删除（清空回收站）也会同步**：`purge` / `purgeTrash` 把被删笔记写入 `sync_change_log`（`deleted`）。只有笔记已从发送端数据库永久清理时，接收端才收到无正文的 `note` + `deleted` 并分流：本地该笔记已在回收站则硬删本地（依赖 `ON DELETE CASCADE` 级联）让两端库一致；本地仍在使用则软删（移回收站、可恢复），避免静默销毁已恢复内容。详见 [数据模型 §5](data-model.md#5-删除回收站与永久删除)。
- **移入回收站也会同步原树位置**：`remove`（移入回收站）除了记录 `note` 的 `deleted`，现在还会为被删的**原始树 placement** 记录 `placement` / `deleted`。此前只记了 `note`，对端收到后只软删笔记并自建回收站 placement，却保留了该笔记原来的树位置行，两端数据库不一致。补录后接收端会把原位置一并删除。新创建的回收站 placement 仍**不**写同步日志（各设备各自的本地视图产物），撤销/恢复走本地 `placement_deletions` 快照并通过 `note` + `updated` 让对端清除其回收站 placement，故补录不会干扰撤销/恢复。详见 [数据模型 §5](data-model.md#5-删除回收站与永久删除)。
- **清理未使用的附件也会同步**：`clearUnusedAttachments`（UI 的「清理未使用的附件」按钮及维护任务）为每个被删附件写入 `sync_change_log`（`attachment` / `deleted`）。接收端 `applySyncChanges` 没有独立的 `attachment` 分支，显式 `attachment` 删除变更会被并入 `attachmentCleanupCandidates`，在批次末尾由引用感知清理函数统一处理——仅当本地无任何笔记正文仍引用该附件时才删除元数据行。这样附件的删除也能确定性收敛，而不会因变更被静默丢弃而让对端长期残留过期附件行。

### 5.3 同步边界与多端访问

- **单权威库优先**：多端同时编辑同一常驻服务器（形态 B）时，并发由乐观版本号（`expectedVersion` / `If-Match`）控制，冲突返回 `409`。Web 客户端在直接保存命中 409 时会弹出**保存冲突对话框**：拉取服务端最新内容，以 GitHub 风格 diff 展示「远端 vs 本地未保存」差异，并提供「保留我的 / 采用远端 / 稍后处理」三种处理（保留我的 = 以新 `expectedVersion` 仅提交本地待保存字段；采用远端 = 失效缓存采用服务器内容；稍后处理 = 保留本地编辑不动作）。这是首选的多端模式。注意该对话框只覆盖直接保存路径；经 `sync/push` 的 last-write-wins 合并不触发 409，由**同步冲突面板**呈现（见下文与 [架构设计 §4.1.7](architecture.md#417-保存冲突提示)）。
- **增量同步是离线/迁移手段**：`sync/push` 的 LWW 不处理字段级冲突——同时修改同一笔记时，较旧的一方会被整体丢弃，但被丢弃一侧的内容会作为同步冲突记录呈现给用户，供其显式选择保留哪一侧（见 §5.7）。它适合"主库定期推到备份库"或"多端搬运"，不适合双向高频同步。
- **设备凭据不跨库**：设备令牌只存在于服务器进程内存。增量同步不携带设备令牌；把数据库迁移到新服务器后需要重新登录或配对。
- **受保护笔记天然可迁移**：密文随变更日志原样传输，新库用原主密码即可解锁。
- **不要双写**：不要把同一份 SQLite 文件同时挂到多个服务器进程，WAL 不跨进程协调，会导致写冲突或损坏。需要迁移时停服后整体搬运数据库文件与 `attachments/` 目录。
- **维护任务冷却**：`POST /api/v1/maintenance/database` 有 15 分钟冷却（`MAINTENANCE_COOLDOWN_MS`），冷却期内返回 `429`；同时只允许一个任务排队或运行，第二个请求返回 `409`。这防止维护接口被滥用为 DoS。
- **移动端同步服务端地址**：移动端的唯一服务地址来自设置中的「与 Linux 服务端同步的地址」（`settings.syncServerUrl`）；启动时把遗留的 `ygdria.api`（Capacitor Preferences）一次性并入 `syncServerUrl`，之后重连一律使用该地址。移动端的 `deviceToken` 经 `capacitor-secure-storage-plugin` 安全存储，与桌面端 `safeStorage` 等价。

### 5.4 同步环预防（`X-Ygdria-Sync-Origin`）

当桌面端（形态 A）通过远端代理将本地知识库与形态 B 服务器同步时，存在同步环的风险：桌面端轮询远端拉取变更 → 写入本地 SQLite → 本地 `sync_change_log` 产生新记录 → 下次拉取时这些记录又被推送到远端 → 远端写入 `sync_change_log` → 再次被拉取回来。

为防止此循环，形态 A 在以下场景中标记请求头 `X-Ygdria-Sync-Origin: remote`：

1. **`POST /api/v1/sync/push`**：远端拉取的变更在推入本地时，服务端通过 `isPulledRemoteWrite(req)` 检查该头部，若为 `remote` 则跳过 `sync_change_log` 写入，避免本地为远端变更创建新的同步记录。
2. **`POST /api/v1/attachments/by-hash/:hash`**：同步附件上传时，`recordSyncChange` 参数设为 `false`，避免附件元数据的同步变更再次被记录。

`isPulledRemoteWrite` 的实现要求 `localToken` 已配置（形态 A 本地 API 的安全标志），且请求头 `x-ygdria-sync-origin` 精确等于 `"remote"`。形态 B（独立服务器）忽略此头部，因为其所有客户端都是直接写入的，必须始终产生同步记录。
### 5.5 大批次同步与快照正文

- 同步批次按目录依赖排序。批次内存在同一父位置的多条记录时，子位置等待这些记录全部就绪。批次外的父位置不参与排序。目录循环在应用前返回 409，排序不修改变更编号和游标。
- 快照缓存按各条记录的 UTF-8 JSON 字节数及数组分隔符累计大小，超过缓存上限即停止计量并返回 413。

- `application/vnd.ygdria.sync+json` 只用于 `POST /api/v1/sync/push`，支持 `Content-Encoding: gzip` 或原文；Brotli、叠加编码及其他接口使用该类型返回 415。现有客户端发送 gzip，不受影响。Brotli 仅保留为同步响应的压缩格式。
- gzip 异步解压时通过 `maxOutputLength` 约束输出；上限取 16 MiB 与路由 bodyLimit 中较小者，编码后的请求体也受限。解压超限返回 413，损坏压缩流或非法 JSON 返回 400；设备认证保持在解压之前，公开登录/配对接口不会进入同步解压流程。

- 客户端在补齐正文后按完整请求的 UTF-8 JSON 字节数拆批，目标为 4 MiB，每批最多 500 条；接收端仍限制解压后请求为 16 MiB。收到 413 时按原顺序递归减半重试；单条实体超过 16 MiB 时明确报错，不能靠拆批恢复。
- 只有整页所有子批次应用成功且附件传输完成后才推进游标。中断后从已确认游标重试，已应用的数据依靠现有幂等合并处理。
- 单条正文接口支持可选 `session` 参数。快照批量正文超限时，客户端使用同一会话读取单条正文；会话失效返回 `409 SYNC_SNAPSHOT_EXPIRED`；会话内版本缺失返回 404，不回退读取实时数据库。
- 批量补齐正文时，单条回退请求最多并发三条。增量同步中，正文版本在读取元数据后已变化时，从同一游标重新读取元数据和正文，成功应用后再推进游标。
- 变更日志按实体索引判定更新是否已被后续记录取代。上传游标推进时只登记本次新确认范围内的笔记。

### 5.6 回收站状态同步

- 尚未永久清理的笔记在增量同步和全量快照中都传输完整笔记状态（包括 `deletedAt`、正文和附件引用），使用普通笔记状态合并路径。软删除日志在输出时解析为当前状态，不能与永久清理的无正文删除事件混用。
- 接收端保留回收站中的笔记、移除旧的活动树位置并创建本地回收站位置；重复传输不会把软删除误当成永久清理。全量快照包含回收站笔记，但不复制各端自行生成的回收站位置。
- 状态仍按 `updatedAt` 合并，较新的本地恢复不会被较旧的软删除覆盖；永久清理的笔记通过现有快照的 `note / deleted` 记录显式传输，接收端沿用增量同步的删除规则。缺少某条笔记的快照不会触发删除，切换同步服务器时也适用。
- 永久删除只保留 `sync_change_log` 中的删除事件，不保留笔记墓碑。增量日志仍在时，删除事件直接传播；日志裁剪后，协议 2 快照通过笔记缺席传播并触发本地对账。

### 5.7 故障恢复与快照资源

- 快照续页必须命中原会话；被淘汰、过期或服务重启后返回 `409 SYNC_SNAPSHOT_EXPIRED`，客户端最多重新从第一页尝试两次，每次使用新会话，不沿用旧分页位置。
- 快照缓存最多两个会话，共用 256 MiB 的序列化字节预算；超预算的单个快照返回 413。正文索引在会话创建时构建一次；空闲五分钟的会话在访问时清理。此预算限制缓存留存数据，不等于进程峰值内存上限。
- 最后一页返回后会话仍保留，以供正文和附件同步。客户端应用完成后通过 `/sync/advance` 的 `snapshotSession` 字段确认并释放；确认游标必须匹配已完整交付的快照。
- 上传与下载两个方向的 LWW 拒绝都会捕获为同步冲突：上传时远端较新而拒绝本机修改，下载时本机较新而拒绝远端修改（否则该远端编辑会被下一次上传静默覆盖）。冲突在每个实际请求返回后立即持久化，早于后续子批次、附件传输及游标推进。持久化失败中止同步，避免无记录地跳过冲突。
- 判断同步冲突时比较标题、正文哈希、笔记类型、属性和保护、归档、回收站状态。冲突比较排除版本号、时间戳和存储编码。
- 冲突记录在检测时刻快照双方内容（普通笔记的正文、标题、标签和代码语言）并标记来源方向；冲突面板按快照显示各字段差异，不依赖打开面板时的远端实时状态。旧版本持久化的记录缺少快照时，面板回退为实时拉取远端内容。
- 本机原笔记已被删除并返回 404 时，冲突不再要求保留正文副本。冲突面板提供“删除远端版本”，客户端跳过该旧远端更新、完成游标确认，并将本地已有的删除变更上传到远端。远端正文不作为恢复本机原笔记的依据。
- 每次同步开始时补发本地已应用游标的远端确认，即使本轮没有新数据。桌面远端请求的超时覆盖响应头和完整正文接收。桌面代理对 GET 请求的连接超时（含 `UND_ERR_CONNECT_TIMEOUT`）最多重试两次，分别等待 250 和 750 毫秒。主进程通过 IPC 返回传输错误，渲染进程在整轮检查或同步失败后记录一次错误。
- 桌面端正常每 15 秒检查远端状态。检查和随后触发的自动同步计为一轮，执行期间跳过重复轮询。连续发生传输错误时，从每轮失败结束起依次等待 30、60、120、300 秒，后续等待时间保持 300 秒。窗口聚焦和保存完成遵守等待时间，网络恢复可立即触发检查，手动同步可立即执行。成功或切换同步服务器后恢复正常频率。HTTP 错误不计入连续传输失败次数。


### 5.8 外部修改通知与结构依赖顺序

- 桌面 UI 在前台每 2 秒独立轮询 `GET /api/v1/tree/version`，读取本机同步日志 AUTOINCREMENT 高水位。远端同步退避期间仍按原频率检查本机变更。轮询不传输整棵树，日志清理不会使高水位回退。
- 工作区版本变化时刷新目录、搜索和元数据缓存。客户端保留未提交的草稿及其原始版本，写入时仍进行乐观并发检查。
- 编辑模式允许自动同步。存在待保存内容、保存失败或未处理冲突时，增量批次暂缓该笔记及可识别的关联记录，其他笔记继续传输。每个方向仅确认连续完成的批次。客户端为每个远端分别记录上传和下载的临时读取位置，阻塞持续且没有新变更时只检查同步状态。任一阻塞解除、进程重启或重建基线后，从持久游标重新读取未确认的批次。
- 编辑、草稿或冲突会推迟权威快照。快照写入期间收到编辑请求时，客户端等待已提交的写入完成并刷新笔记后再进入编辑模式。迁移至空服务端前等待草稿保存，仍在编辑或保存失败时停止迁移。
- 暂缓期间若发现普通笔记的远端版本或更新时间晚于草稿的基础版本，客户端在本次会话内记录该变化。本地写入完成后，下一轮同步在上传前比较双方的标题、正文、标签和代码语言。存在差异时保留双方快照，交由同步冲突面板处理。受保护笔记仍使用密文同步路径。
- 同一物化同步批次按笔记、父 placement 到子 placement、placement-order 和其余实体排序。发送端在请求拆包和 413 二分之前排序，兼容旧接收端；接收端也进行依赖排序。原始 changeId 和整页游标不变，不对增量日志本身重排。
- 这解决创建目录、移入笔记后再次调整目录位置时，日志合并使子节点排在新父节点之前的外键错误。批次内循环依赖返回 409，不部分应用。

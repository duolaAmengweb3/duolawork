# DuolaWork v3.1 演进技术规格与安全边界文档

> **基线版本**：`main @ 9be1791`（DuolaWork 3.0.0，Electron 45.5.0 / Node >= 24 / SQLite `v2_*` / React 19 + Vite）
>
> **目标**：在不破坏现有日常办公（协作空间「资料 / 任务 / 资源」、定时情报任务、DuolaBase 连接器与 Vault 凭证库、Antigravity / Codex 0 Token 额度监控）的前提下，分三期补齐对标 T3 的高价值核心能力：**对话操控感与原生权限刹车**、**轻量内置开发工作台**、**多设备与手机端远程遥控**。
>
> **文档性质**：供主线开发与核验直接落地的工程规格，包含表结构、协议映射、接口契约、失败兜底与明确不做清单。

---

## 0. 全局原则与硬性边界（所有阶段必须遵守）

### 0.1 兼容性与现有资产红线
1. **定时任务与日常工作流零中断**：现有对话、每日定时任务（如 `Xhunter` 日报）、协作空间资料目录与版本记录不得迁移丢失或改变触发语义。所有 SQLite 变更必须为 `CREATE TABLE IF NOT EXISTS` 或带安全默认值的幂等 `ALTER TABLE ADD COLUMN`。
2. **受保护实例红线继续全链路生效**：`isExcludedClaudeVps`（`src/shared/types.ts`）、`/opt/duolawork/current`、已有 `systemd` 服务与 `~/.config/agent-hub` 凭证文件不得受任何功能影响。
3. **零额外 LLM Token 浪费原则**：消息排队增删改、对话分叉创建、权限确认卡片、私密输入卡、Git 状态与 Diff、内置预览器操作、节点状态与升级检查，**全部走纯确定性 API / CLI 原生控制面 / RPC**，严禁为此额外部署或唤醒任何模型回合。
4. **Fail-Closed 安全底线**：
   - 任何等待人工确认的权限弹窗在**超时、断线或服务重启时一律按拒绝/取消处理**，严禁自动放行。
   - 任何私密输入值（密码、API Key、验证码、PIN）严禁写入 SQLite、对话正文、SSE 历史回放或本地日志文件。
   - 内置预览浏览器必须使用独立分区，绝不读取或复用用户日常系统 Chrome 配置文件及 Cookie。
5. **前端工程规范（延续 `DW2-11` 与三栏对齐约束）**：
   - 严禁出现原生 `<select>`、`<details>`、`<datalist>`；严禁新增引入重依赖导致入口 JS gzip 超出既有预算（参考基线 `~222 KB`）。
   - 右侧协作空间所有扩展页（含新增「预览」「改动」）复用单层平铺分割线风格，在 `280px`（最窄桌面侧栏）、`390px`（手机竖屏）与 `1360px`（标准桌面）的浅色 / 深色主题下，无文字竖折、无横向溢出、触屏与键盘焦点可访问。

### 0.2 明确的“不做清单”（Explicit Non-Goals）
为保持产品聚焦、避免重度研发工具化或额度失控，本路线图**明确不做**：
1. **暂缓（第四期搁置）**：主会话 AI 自主批量创建 Mate、并发派活、自主编排子 Agent 团队。理由：当前多 Agent 并行容易失控与成倍消耗配额；Mate 的创建与跨会话投递保留由人控制或在现有单次 `workmate_send` / `↗ 转发` 上完成。
2. **重度代码与 PR 托管体系**：不做 GitHub/GitLab PR 审查队列、行内 Review 线程、自动 Merge 栈、CI 日志托管、三路冲突合并编辑器。
3. **iOS / Android 手机模拟器控制**：不引入设备农场或原生移动端模拟器驱动。
4. **自主绕过风控/人机验证**：内置浏览器及 Agent 动作严禁尝试识别、求解或绕过验证码（CAPTCHA / Turnstile / Proof-of-Work），遇到拦截必须停下交还人工处理。

---

## 第一期：对话操控感 + 原生权限刹车 + 私密输入卡

### 1.1 干活时继续发消息排队与中途插话（Queue & Steer）

#### 1.1.1 问题与目标
当前 `src/server/threads.ts` 在成员处于 `running` 状态时前端输入框受限，无法预排后续指令或向运行中的底层 CLI 注入纠偏。目标是在不打破“**单个会话同一时刻最多一个运行中回合**”不变量的前提下，支持：
- **待发队列**：随时连发多条消息进入队列，支持查看、编辑文案、取消删除、调整先后顺序、一键置顶为“马上插话”。
- **中途插话（Steer）**：向正在运行的回合实时注入新指令（能原生热插话的用原生接口；不支持热插话的显式确认“优雅终止当前回合后再发下一句”）。

#### 1.1.2 数据模型（SQLite `v2_thread_queue`）
```sql
CREATE TABLE IF NOT EXISTS v2_thread_queue (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  body TEXT NOT NULL,
  images_json TEXT NOT NULL DEFAULT '[]',
  receipt_member_id TEXT,
  client_request_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | dispatching | canceled | consumed
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_queue_client_req
  ON v2_thread_queue(thread_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_thread_queue_thread_pos
  ON v2_thread_queue(thread_id, status, position);
```

#### 1.1.3 HTTP 与 SSE 契约
- `GET /api/v2/threads/:id/queue`：返回当前 `status = 'queued'` 的列表（按 `position ASC`）。
- `POST /api/v2/threads/:id/queue`：入队（支持 `clientRequestId` 幂等去重）；若当前会话**无运行中回合且无待审批卡片**，可直接走原有 `sendUserMessage` 立即发送，避免额外延迟。
- `PATCH /api/v2/threads/:id/queue/:itemId`：修改 `body` 或移动顺序（`beforeItemId` / `moveToEnd`）；若该条已进入 `dispatching` / `consumed`，返回 `409 Conflict`。
- `DELETE /api/v2/threads/:id/queue/:itemId`：取消出队（状态标为 `canceled`）；已发出同样返回 `409`。
- `POST /api/v2/threads/:id/queue/:itemId/steer`（或 `POST /api/v2/threads/:id/steer` 直接发送插话内容）：触发插话逻辑（见下表）。
- **SSE 事件**：`thread.queue_updated`（携带 `threadId` 与最新队列快照）。

#### 1.1.4 各运行端驱动实测与插话路由矩阵
必须按底层运行端真实能力分层实现，**严禁对任何运行端并发开第二个回合**（`acquireSlot` 保持串行保护）：

| 运行端 (`resolveEffectiveDriverKind`) | 原生热插话能力 | 实现路径（`AgentDriver.steerTurn?`） | 不支持或状态变更时的兜底 |
| :--- | :--- | :--- | :--- |
| **`codex-app-server`** | **支持**（已核对 `codex app-server generate-ts`：`TurnSteerParams`） | 通过活跃 `activeTurns` 的同一条 `JsonRpcStdioClient` 发送 `turn/steer`，入参 `{ threadId: nativeSessionId, expectedTurnId: nativeTurnId, input: [{ type: 'text', text }], clientUserMessageId }` | 若返回回合已结束错误，按普通出队接续下一轮，绝不报错丢失用户文本 |
| **`acp-stdio`（`agy acp`）** | **支持**（官方文档已说明：运行中发送 `session/prompt` 即 steer 当前回合） | 对支持并发提示的活跃 ACP 会话直接发送 `session/prompt`；同时保留旧流接收通知直到最终结果返回 | 若当前 ACP 会话即将结束或版本报错拒绝，自动转为“等待本轮结束（或触发 `abortTurn` 确认退出）后作为新一轮发出” |
| **`claude-cli` / `remote-bridge` / `webhook-bot` / 非活跃连接** | **不支持热插话** | 接口显式返回 `mode: 'stop_and_send'` 或由 UI 提示「停止当前回合并发送此消息」：先调用 `abortTurn` 并确认原尝试终态后，再把该条放到队列最前立即出队执行 | 若 `abortTurn` 未能确认退出（参考 `isWorkMateStopUncertain` 机制），暂停自动发送并提示用户手动重试，防止双回合并发写坏上下文 |

> **队列出队边界（关键）**：
> - 仅当当前活跃回合以 `turnStatus === 'completed'` 结束，且**无待处理权限审批卡**时，自动按 `position ASC` 取出队首发送。
> - 一旦发生 `failed`、`timed_out` 或用户主动点「停止」，**自动暂停队列**，在聊天栏顶部保留未发队列并提示原因，必须由用户点「继续发送」或删改后再继续——避免前一步已经出错，后几条还盲目连续跑完烧光额度。
> - `remote-node` 运行端在 `src/node-runner/index.ts` 与 `src/server/node-hub.ts` 新增 `turn.steer` RPC，透传 `attemptId` 与新文本；如果远端是旧版节点未支持 `turn.steer`，走 `abortTurn` + 下一轮安全降级。

---

### 1.2 对话任意节点分叉（Conversation Fork）

#### 1.2.1 目标与产品边界
用户可在任意一条**已完成**的对话消息（`turnStatus === 'completed'` 且非 `running`/`queued`）旁点击「从这里分叉新对话」，复制截至该消息 `seq <= target.seq` 的历史，生成一个独立新会话试验替代方案，不污染原对话。

#### 1.2.2 数据结构与 API
- 在 `v2_threads` 新增可空列：`forked_from_thread_id TEXT`、`forked_from_message_id TEXT`。
- `POST /api/v2/threads/:id/fork`：入参 `{ upToMessageId: string; title?: string; switchMemberId?: string }`。
  1. **严禁分叉未定稿内容**：若目标消息仍处于 `running` / `queued` / `waiting_user`，返回 `400`。
  2. **消息快照复制**：在事务内新建 `thread`（默认继承 `projectId`、`workspacePath`、`activeOwnerMemberId`、`permissionMode`；标题默认 `原标题 · 分支`），将原会话 `seq <= target.seq` 且为普通交互消息的记录深拷贝进新会话（含聊天图片引用，重置可运行字段；**不复制**原会话的 `v2_workmates`、`v2_tasks` 定时任务及协作空间文件树，避免一分叉就把定时日报也双倍触发！）。
  3. **底层上下文迁移**：
     - 若分叉前后均为 `codex-app-server`（同成员同 `cwd` 且目标消息含 `nativeSessionId` / `nativeTurnId`），可优先尝试官方 `thread/fork`（`ThreadForkParams: { threadId, lastTurnId, cwd, excludeTurns: true }`）；失败则无感回退通用路径。
     - 通用路径（涵盖 `agy acp`、`Gemini2VPS`、换成员分叉）：新会话 `nativeSessionId = null`，第一轮自然复用现有 `src/server/handoff.ts` 的 48KB 预算全量历史交接打包发给目标成员。

---

### 1.3 接通 CLI 原生权限开关与审批卡片（Native Permission Gates）

#### 1.3.1 问题定性与方案原则
已核实当前代码默认全开：
- `codex-driver.ts` 第 296/311/344/350 行写死 `approvalPolicy: 'never', sandbox: 'danger-full-access'`；
- `acp-driver.ts` 第 106 行写死 `['acp', '--dangerously-skip-permissions']` 且第 330 行收到 `session/request_permission` 直接自动选 `allow_once`/`allow_always`；
- `claude-cli-driver.ts` 第 359 行写死 `--permission-mode bypassPermissions`。

**原则**：不重复造一套基于关键词猜测的规则引擎，而是直接把各家 CLI 原生的审批判定接回 DuolaWork UI。

#### 1.3.2 三档权限策略（`PermissionMode`）
在 `v2_threads` 新增 `permission_mode TEXT NOT NULL DEFAULT 'full_access'`（用户已拍板：既有老对话与以后新建的对话均默认采用 `'full_access'`（全自动），需要严谨操作时再按单个对话随时切换为 `'approval_required'` 或 `'read_only'`；全局设置保留可选更改新建默认档位的能力）：

1. `'full_access'`（全自动）：完全沿用当前行为，适合全托管低风险事务。
2. `'approval_required'`（关键操作先问我）：只读检索放行；涉及写盘、删除、执行 Shell、跨工作目录访问或敏感工具时，CLI 暂停回合并发起审批请求，聊天界面出现即时确认卡片（同时阻断自动出队）。
3. `'read_only'`（只出方案不动手）：严格只读讨论模式，禁止一切写文件与修改命令。

#### 1.3.3 各运行端原生协议映射（已核对协议原文）

| 运行端 | `'full_access'` | `'approval_required'` | `'read_only'` |
| :--- | :--- | :--- | :--- |
| **`codex-app-server`** | `approvalPolicy: 'never'`<br>`sandbox: 'danger-full-access'` | `approvalPolicy: 'on-request'`<br>`sandbox: 'workspace-write'`<br>拦截 `ServerRequest`：<br>• `item/commandExecution/requestApproval`<br>• `item/fileChange/requestApproval`<br>• `item/permissions/requestApproval`<br>映射决策：`accept`（允许这一次）/ `acceptForSession`（本轮会话同项放行）/ `decline`（拒绝继续执行）/ `cancel`（取消本轮） | `approvalPolicy: 'on-request'`<br>`sandbox: 'read-only'`<br>若底层仍触发写操作审批请求，直接回复 `decline` |
| **`acp-stdio`（`agy acp`）** | 启动参数带 `--dangerously-skip-permissions` | 启动参数**不传** `--dangerously-skip-permissions`；`session/new` / `session/resume` 后保持 `default` 模式（可选支持只确认命令不确认工作区内编辑的细粒度后续扩展）。<br>拦截 `rpc.onRequest('session/request_permission', params)`，转发 `params.toolCall` 与 `params.options` 给用户确认；回写 `{ outcome: { outcome: 'selected', optionId } }` 或拒绝/取消选项 | 启动参数 `--sandbox` + 会话模式设为 `plan`；对任何变更类 `session/request_permission` 回 `{ outcome: { outcome: 'cancelled' } }` |
| **`claude-cli`** | `--permission-mode bypassPermissions` | **诚实能力边界**：当前非交互 `--output-format stream-json` 无长连接双向审批通道，UI 在成员为 `claude-cli` 时对「关键操作先问我」明确标注“当前接入模式仅支持全自动或只读，不支持中途单步确认”，防止做出假开关误导用户 | `--permission-mode plan`（或复用现有 `--tools ''` / 只读工具集约束） |

> **关键实现注意点（`IdleRpcPool` 与连接生命周期）**：
> - `agy acp` 不同 `permissionMode` 对应不同的进程启动参数（是否带 `--dangerously-skip-permissions` 或 `--sandbox`），因此 `AcpStdioDriver.clientKey(input)` 必须把 `permissionMode` 纳入缓存 Key，防止高权限池化进程被低权限会话复用！
> - `CodexAppServerDriver` 同样需要在 `clientKey` 与 `thread/start` / `thread/resume` / `turn/start` 中携带该对话当前的 `approvalPolicy` 与 `sandbox`；切换权限档位时若复用同一原生线程，必须显式覆盖参数或新建配置隔离。

#### 1.3.4 审批链路持久化、跨机穿透与防卡死规则
1. **持久化表 `v2_pending_approvals`**：
   - 字段：`id, thread_id, attempt_id, message_id, kind ('command'|'file_change'|'permission'|'secret'), title, summary, detail_json, options_json, status ('pending'|'approved'|'denied'|'canceled'|'expired'), chosen_option, created_at, resolved_at`。
   - API：`GET /api/v2/approvals?status=pending`、`POST /api/v2/approvals/:id/respond`。
   - SSE 事件：`approval.created`、`approval.resolved`。
2. **跨机器穿透（`node-hub.ts` & `node-runner/index.ts`）**：
   - 沿用现有 `turn.tool_call` / `turn.tool_result` 双向帧模式，新增 `turn.approval_request`（节点发往服务端）与 `turn.approval_response`（服务端发回节点，带 `callId` / `approvalId`）。
   - 如果人工点击期间断网重连，`node-hub` 在节点重连 `node.hello` 后、或在用户提交响应时若对应节点临时掉线，给出清晰状态；未收到确认前节点侧挂起等待（或超长等待超时后按 `decline` / `cancelled` 返回）。
3. **不活跃看门狗与重启恢复边界**：
   - 当 `attempt` 处于“等待用户审批”状态（可在 `registry.ts` 增加 `waiting_approval` 状态脉冲，对应 `turnPhase`），**暂停或重置 15 分钟 `CHAT_IDLE_MS` 超时计时**，防止用户去吃饭未点确认就把正常干活中的回合误判超时杀掉！但当用户点击后立即恢复计时。
   - **服务异常重启对账（`reconcile`）**：凡服务端启动时库里仍处于 `status = 'pending'` 的审批项，原底层进程已不存在，启动清理时一律标为 `expired` 并关联结算对应中止回合，**严禁重启后自动批准**。
4. **后台定时任务完全隔离（重大红线）**：
   - 由调度器自动触发的定时任务（`tasks-fsm.ts`）与无人在场的自动化步骤，**绝不读取对话的 `approval_required` 模式进入无止境人工弹窗**（保持任务既有的执行策略 / 只读或沙盒约束），防止凌晨 2 点无人值守的定时任务因为弹了框而死等一晚，同时也避免阻塞同一成员槽位。

---

### 1.4 私密输入卡（Ephemeral Secret Input）

1. **工具声明**：仅向交互对话负责人（`principalKind === 'thread_owner'`，排除任务 Worker / Mate 巡检）在 `ScopedTurnMcp` 暴露 `user_secret_request` 工具，参数 `{ label: string; reason: string; fieldName?: string }`（支持多字段配置时明确标注敏感掩码与非掩码字段，例如登录邮箱非掩码 + 密码掩码）。
2. **前端卡片**：收到 `approval.created`（`kind === 'secret'`）时渲染密码输入卡片（带显示/隐藏切换眼标，明确标注“仅本次运行临时使用，不写入聊天记录与数据库”）。
3. **服务端零落盘交接**：
   - `POST /api/v2/approvals/:id/secret` 提交的值**绝不写入 SQLite**、不发到 SSE、不进日志，只通过内存回调交付给阻塞等待中的 `user_secret_request` 工具调用：
     - 工具返回给当前回合的是执行机系统临时目录下权限为 `0600` 的文件路径。远端节点走 TLS 或已有的本机回环 SSH 隧道，且该响应不参与工具重放。授权命令应直接接受文件参数或通过标准输入读取该文件。将文件内容打印到终端会使原生工具有机会在自己的记录中保留明文。
     - 同时把提交的密钥值注册进该 `attemptId` 的临时内存掩码表，扩充 `redactSecrets`（`src/server/drivers/types.ts`）对该回合输出正文与错误信息做强制脱敏。
     - 回合结束时在 `finally` 中强制物理删除该临时文件与内存脱敏表。

---

## 第二期：轻量开发工作台（内置共享预览浏览器 + 常规代码改动查看）

### 2.1 内置共享预览浏览器（Embedded Preview Browser）

#### 2.1.1 桌面端架构选型（基于 `desktop/main.cjs`）
现有桌面端运行于 **Electron 45.5.0**，`BrowserWindow` 启用了 `contextIsolation: true, nodeIntegration: false, sandbox: true`。
- **采用 Electron `WebContentsView`（严禁使用已废弃且安全问题多的 `<webview>` 标签）**：
  - 主进程根据渲染进程汇报右侧协作空间「预览」区占位容器的 `{ x, y, width, height, visible }` 矩形坐标，由主窗口挂载并同步裁剪/调整 `WebContentsView` 几何尺寸；收起协作空间或切换到「资料 / 任务 / 资源 / 改动」时即时 `setVisible(false)`，避免遮挡弹出菜单、模态框或下拉层（关键！Electron 原生 `WebContentsView` 浮在 DOM 之上，前端下拉框打开或侧栏关闭时必须通过 IPC `dw2:preview-visibility` 临时隐藏或截图替身降级，不能出现原生视图穿透遮挡弹窗的问题）。
  - 支持「独立窗口弹出」：复用已有 `dw2:open-popout` 思路打开独立桌面预览窗。
- **独立沙盒 Session**：
  - 使用专用 `session.fromPartition('persist:duolawork-preview')`（或无持久化临时分区开关），与系统 Chrome 完全隔离；对所有站点请求强制校验协议白名单。
- **纯 Web / 手机端降级**：
  - 当检测到 `!window.duolaworkDesktop?.isDesktop`（用户在手机或普通浏览器打开 DuolaWork）时，「预览」栏自动优雅降级：优先显示当前目标地址说明、可嵌入页面（受限于外部站点 `X-Frame-Options` / CSP）提供提示卡 + 一键在新标签页打开，以及最近一次 AI 截取的可视化状态快照，不报死错。

#### 2.1.2 核心功能与安全边界
1. **地址栏与安全白名单**：
   - 允许加载：`http://127.0.0.1:*`、`http://localhost:*`、`http://[::1]:*`、`https://*`；允许用户输入裸端口如 `:3000` 自动补全为 `http://127.0.0.1:3000/`。
   - **严格拒绝**：`file://`、`javascript:`、`data:`、`vbscript:`、`chrome://`、`electron://`；`setWindowOpenHandler` 默认同标签拦截或拒绝任意系统级弹窗。
2. **工具栏交互**：前进 / 后退 / 刷新 / 停止、视口预设切换（自适应铺满 / 桌面 1280 / 手机 390，主进程内通过 `webContents.enableDeviceEmulation` 控制 CSS 视口，不篡改原应用外框）、深浅色模拟切换（`nativeTheme` 或 DevTools `Emulation.setEmulatedMedia` 仅作用于该 `WebContentsView`）、控制台报错徽标（监听 `console-message` >= error 与 `render-process-gone` / 未捕获异常）。
3. **Agent 协同工具（默认可关/按对话开关授权，挂在 `ScopedTurnMcp`）**：
   - 工具清单：`preview_status`、`preview_navigate`、`preview_snapshot`（返回可访问性元素清单/可见文本截断 + 最近控制台错误 + 可选保存当前视口截图到协作空间或临时路径供多模态模型直接查看）、`preview_act`（点击 / 输入 / 滚动）。
   - **三大控制边界**：
     1. 对非本机回环地址（即公网 `https://` 站点）执行写操作/提交表单时，若对话处于 `approval_required` 档位，先触发权限确认卡；
     2. 发现任何验证码或人机校验弹窗时，工具立即停止并向对话回报需人工在内置预览窗口内亲自完成验证；
     3. 严禁 Agent 通过该预览窗口静默抓取后向未授权第三方外发凭证。

---

### 2.2 常规代码改动查看（Lightweight Git Diff & Branch Basics）

#### 2.2.1 适用边界
- 仅当当前对话已绑定 `thread.workspacePath` 且该目录为有效 Git 工作树（通过 `git rev-parse --show-toplevel` 校验）时，才在右侧显示轻量「改动」视图（未绑定或非 Git 目录的日常办公对话隐藏该标签，保持零噪音）。
- 若绑定的工作目录落在 `remote-node` 上，第一版可通过节点 RPC 复用同一套白名单只读查询接口，否则明确提示仅本机目录可即时看改动。

#### 2.2.2 后端白名单 Git API（零 Shell 拼接 + 防路径穿越）
所有命令一律使用 `execFile('git', args, { cwd: repoRoot })`，严禁模板字符串拼 shell 命令；所有单文件路径入参必须经过 `path.resolve(repoRoot, filePath)` 校验严格位于 `repoRoot` 内且禁止 `.git/` 内部文件。
1. `GET /api/v2/threads/:id/git/status`：
   - 返回 `{ isRepo, branch, ahead, behind, stagedCount, unstagedCount, files: Array<{ path, status, additions, deletions }>, truncated }`。
   - 上限保护：最多返回 500 个变更文件，超出标记 `truncated: true`，防止 `node_modules` 未忽略时卡死界面。
2. `GET /api/v2/threads/:id/git/diff?path=...`：
   - 返回单文件的统一 Diff 文本、基础元信息及变更行数统计。
   - 保护边界：二进制文件（如图片/编译产物）直接返回 `isBinary: true`（图片可复用图片预览）；单文件 Diff 超过 `200 KB` 返回截断提示，不一次拉爆浏览器内存。
3. `POST /api/v2/threads/:id/git/discard`（`{ path: string }`）：
   - **高危操作强制二次确认**（UI 必须弹出明确确认，写明路径并区分“恢复已跟踪文件”与“永久删除未跟踪新文件”）。
   - 仅允许针对单个文件调用 `git checkout -- <file>` / `git restore --staged --worktree -- <file>` 或对单条未跟踪文件删除，**绝不提供无二次确认的一键 `reset --hard` / `clean -fdx`**。
4. `POST /api/v2/threads/:id/git/branch`（`{ name: string; create?: boolean }`）：
   - 分支名使用严格正则及 `git check-ref-format --branch` 校验，存在未保存风险时按 Git 原生报错友好提示用户，不做破坏性 `-f` 强切。

#### 2.2.3 UI 设计约定
- 延续 `src/web/styles/material-library.css` 单层分割线语言：顶部紧致分支名胶囊 + 一键新建/切分支弹出层 + 变更总数 + 刷新按钮；下方单列文件清单（彩色状态微标 `A` / `M` / `D` / `U` + 单行截断文件名 + 右侧 `+N / -M` + 悬停单文件撤销按钮）；点开文件查看简洁红绿双色逐行对比（支持单栏紧凑布局适配窄面板）。

---

## 第三期：多设备与手机随时遥控

### 3.1 手机浏览器随时遥控与移动端体验打磨

#### 3.1.1 接入与鉴权边界
- **严禁把本机端口无鉴权直接裸奔暴露在公网或不可信局域网**。所有远程/手机访问统一经由已有的 `Cloud Sync`（HTTPS）及 `src/server/auth.ts` 登录态管理（一次性配对/登录码防爆破限流、HttpOnly Session Cookie、可在成员设置页随时吊销 `v2_auth_sessions` 任一手机会话）。
- 本地桌面版仅服务于 `127.0.0.1:8780`；若用户开启云端控制面，通过既有 `ExecutionNodeHub` 将本机与 VPS 节点挂接上去，手机端只需访问云端域名即可安全控制本机电脑、VPS 和全部会话。

#### 3.1.2 移动端高频工作流打磨（`390x844` 竖屏优先）
1. **全局运行与待审批状态条**：手机顶部固定紧凑提示条，实时显示「几台机器运行中 / 有 N 条待确认操作」，点一下直接跳过去，不用翻列表找对话。
2. **手机端单手可控确认卡**：权限审批卡、Clarification 卡、私密输入卡按钮热区 `>= 44px` 高度，文案清晰列出命令或路径，避免手机窄屏按钮折行误点。
3. **随时排队发后续指令 & 看材料**：复用到第一期的排队输入框与第四版已整理的协作空间资料阅读器，让通勤路上用手机浏览每日 Xhunter 日报或批复 AI 的每一步变得跟聊天软件一样顺。

### 3.2 关键事件主动通知（防刷屏通知网关）

#### 3.2.1 严格事件白名单（只推送真正需要人看的事情）
禁止把过程流、心跳或每条普通回复全推送，仅支持勾选以下 **4 类通知**：
1. **弹出高风险权限确认卡或私密输入请求**（最高优先级，不发通知人就一直等在那里）。
2. **后台定时任务 / 长时间对话运行结束**（可配置仅夜间/定时任务完成后推汇总链接，不附长篇正文防止刷屏）。
3. **运行异常失败、超时或关键执行节点离线超过 2 分钟**。
4. **Antigravity / Codex 任一额度降到 `<= 20%`**（每周期冷却去重，不重复报警）。

#### 3.2.2 渠道与安全规则
- 复用已有 DuolaBase 接入的连接器能力（如飞书机器人 / 企业微信 / Webhook）+ 浏览器 Web Notification（页面挂起时系统通知），全部设置存在 `v2_settings`：支持开关总闸、事件分级勾选、免打扰时段、同事件防抖冷却（默认同类告警至少间隔 15 分钟）。
- 所有外发通知文本在拼装前强制经过 `redactSecrets`，且**严禁在通知正文内携带用户隐私源码、对话全量记录或未脱敏路径**。

### 3.3 多机节点监控卡片与安全一键远程升级

#### 3.3.1 多机设备总览面板（在「成员与用量」增强）
针对每一台 `ExecutionNodeRecord`（如 `Mac 本机节点`、`Gemini2VPS ACP`）：
- 显示直观状态卡：主机名、在线/离线时长、上次心跳延迟、当前正在跑的轮次数量、节点上当前运行的 `node-runner` 版本 / Commit（与主控端当前要求版本比对，不一致时醒目标出「可一键更新」）、挂载成员及各家最新剩余额度。
- 配对流程继续收敛成一条带拷贝按钮的引导向导，明确提示本地运行环境（Node 24+ 与内置 CLI）预检状态。

#### 3.3.2 安全的一键远程升级通道（`node.upgrade`）
为避免目前更新 `duola-gemini` VPS 还要人工 SSH 传文件改服务配置，同时绝不开放高危“任意远程 Shell 执行接口”，远程升级必须遵循以下受控闭环：
1. **仅允许升级由受信任控制面签发的静态打包单文件**：主控端构建产出 `dist/node-runner/index.mjs` 时一并计算 `sha256`；升级指令只发送 `{ targetCommit, bundleUrl（带短时效一次性签名）, expectedSha256, sizeBytes }`，节点**绝不执行**通知体里的任意 Shell 脚本。
2. **原子替换 + 跑完再切 + 失败回滚**：
   - **活跃回合不硬杀**：若节点当前有活跃运行中的 `activeTurns`（用户正在聊天或跑定时任务），先拒绝立刻重启或进入 `draining`（排空当前回合），等全部已有回合 settle 后再切换进程。
   - **下载与强校验**：节点把新包下载到 `<releases>/<sha>/index.mjs.tmp`，校验文件大小与 `sha256 === expectedSha256` 后再原子重命名；更新本地指向文件/入口前先备份上一版可运行版本指针。
   - **受监督重启与 30 秒健康回滚**：配合独立看门狗/外层小启动器或 `systemd` 配置启动新版本；如果新进程在 **30 秒内崩溃或未能连回 `node.welcome`**，外层启动器自动回退指向上一版稳定 `index.mjs` 重拉起来，确保远端节点**永远不会因为升级失败而失联成“砖头”**。
3. **升级状态实时反馈**：`ExecutionNodeHub` 记录 `upgradeState: 'idle' | 'downloading' | 'draining' | 'restarting' | 'succeeded' | 'rolled_back' | 'failed'`，通过 SSE 实时更新到页面卡片上。

---

## 4. 分期实施与验收矩阵

| 阶段 | 包含范围 | 核心新增/改造模块（参考路径） | 前置依赖 | 独立上线与验收门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1**<br>对话操控 + 安全刹车 | 1.1 排队与插话<br>1.2 对话任意节点分叉<br>1.3 CLI 原生三档权限 + 审批卡<br>1.4 私密输入卡 | `src/server/db.ts`<br>`src/server/threads.ts`<br>`src/server/drivers/{codex-driver,acp-driver,claude-cli-driver,remote-node-driver,registry,types}.ts`<br>`src/server/node-hub.ts`, `src/node-runner/index.ts`<br>`src/server/app.ts`, `src/web/App.tsx` | 无（基于 `9be1791` 直接开展） | 1. 单测覆盖排队幂等、失败暂停出队、分叉边界、`approval_required` 各驱动映射、超时/重启不自动放行、私密文件 `0600` 清理与脱敏<br>2. 本机真实 Codex / Agy + 远端 VPS `Gemini2VPS` 实测 `approval_required` 弹窗同意/拒绝闭环与 `steer` 实测<br>3. `npm run typecheck && npm run build && npm test` 全绿 |
| **Phase 2**<br>轻量开发工作台 | 2.1 Electron `WebContentsView` 内置预览 + Agent 预览工具<br>2.2 轻量 Git Status / Diff / 单文件撤销 / 切分支 | `desktop/main.cjs`, `desktop/preload.cjs`<br>`src/server/git-workspace.ts`（新）, `src/server/drivers/scoped-turn-mcp.ts`<br>`src/web/CollaborationSpacePanel.tsx`, `src/web/PreviewPane.tsx`（新）, `src/web/ChangesPane.tsx`（新） | 推荐在 Phase 1 后，使预览页公网写操作可复用 Phase 1 审批卡 | 1. 单测覆盖 Git 路径穿越拦截、`200KB`/二进制/500 文件保护、预览 URL 协议白名单、`WebContentsView` 下拉遮挡隐藏状态同步<br>2. Playwright + Electron 真实运行检验 `280px` / `410px` 浅深色「预览」「改动」视图且不污染日常 Chrome<br>3. `typecheck`、`build`、全量测试通过 |
| **Phase 3**<br>多设备与手机遥控 | 3.1 手机竖屏遥控与状态流<br>3.2 4 类防刷屏通知<br>3.3 多机节点面板 + 安全 SHA-256 自升级 | `src/server/notifications.ts`（新）<br>`src/server/node-hub.ts`, `src/node-runner/index.ts`, `src/node-runner/updater.ts`（新）<br>`src/web/App.tsx`, `src/web/MembersUsagePage.tsx`, `src/web/SettingsNotifications.tsx`（新） | 强依赖 Phase 1（手机核心诉求之一即远程点权限确认和排队插话） | 1. 单测覆盖通知去重/免打扰/脱敏、升级包 SHA-256 校验失败拒绝、活跃回合等待排空、失败自动回滚模拟<br>2. Playwright `390x844` 手机端全流程操作 + 对 `duola-gemini` VPS 实测一键热升级闭环<br>3. 全量测试、`package:mac`、`activate:local` 验证通过 |

# DuolaWork v4.2：跨宿主机与 Mate 独立工作区产品级架构设计、开发方案与验收标准

> 2026-12-08 发布记录：真实验收补充了 Git 忽略子目录的完整副本、跨 Unix 账号文件权限，以及切换目录加载时禁止沿用旧目录创建文件夹的检查。最终发布号使用 **4.2.1 / Android versionCode 39 / iOS build 39**，代替下文原定的 4.2.0 / 38。38 的候选 APK 已产生但没有发布到生产更新源，保留其原始字节；39 使用新的不可变安装包。其余功能、隔离与验收要求继续适用。

交付与分层验收结果见 [4.2.1 验收记录](./v4.2.1-acceptance.md)。后台交付按前台让出、后台回调与新最终回执收尾；只读历史回放不会重做模型任务。桌面后台与 VPS 已对齐到运行提交 `80f0317`。

> **文档状态**：已定稿（可直接交接实施的权威规格）
> **目标版本**：`DuolaWork v4.2.0`（桌面端 Electron + Web + Android/iOS 移动端**统一主版本与构建节奏**）
> **替代对象**：彻底替代 `64af9ee` / `fcc7ade` 期间的跨宿主单点补丁，消除现网架构债务
> **前置审计基线**：commit `fcc7ade` · 本机 `1440×900` / 手机 `390×844` / 远端节点 `Gemini2VPS` & `Gemini3VPS` 实测审计（含实库执行账号拓扑核验）

### 2026-12-08 实施审查补充

- 物理节点一律保留配对的 `nodeId`，不根据 `kind` 或主机名猜测合并为 `local`。原生会话使用 `(threadId, memberId, JSON([hostKey, canonicalPath]))` 定位；消息游标和已交付修订号也随工作区隔离。回合开始后持有该快照，改目录不会改变在途回合的发布目标。
- 保留旧客户端的目录 `PATCH` 作为经过同一解析器、允许根目录和实际执行账号校验的兼容入口；前端移除手输裸路径。它不能绕过新工作区契约。
- 本机和节点的独占执行、构建副本、文件发布使用同一执行侧租约。共享目录读取起始的未提交状态，目录和账号凭证保持不同的边界。节点跨 Unix 账号时，由管理员设置项目根目录的继承 ACL；SSH 账号使用固定协议的 `scripts/node-workspace-probe.py` 核验权限，以及 `scripts/node-workspace-launch.py` 在选定目录启动运行端。Git 的目录信任仅作用于该进程及子进程，不修改全局 Git 或登录配置。
- 目录选择器、项目根目录设置及节点设置共同放入按需模块，核心 JS 仍须小于 280 KiB gzip，入口小于 160 KiB，目录模块单独小于 10 KiB；性能回归按相同分组计数，并验证这些模块不出现在首屏入口中。
- 历史 `/var/tmp` 副本只有通过全库引用审计后才删除。历史回执属于证据，不能删改回执来制造“零引用”；存在历史证据引用时保留副本，并在验收记录中说明。

#### 运行中补充消息与交付状态

运行时仍使用同一个“发送消息”按钮，系统自动向支持的原生会话插话。未推送的消息显示“待送达”和“撤回”；已交给执行端的消息显示“正在送达”，不提供插话、排队、停止后发送等分支选择。需要图片字节上传或当前有审批时，系统保留消息并在可交付时发送，避免漏掉附件或跳过审批。

提交立即返回持久化确认，不让 HTTP 请求等待模型完成。ACP 的插话响应可能在整轮结束才返回，不能用独立的 75 秒计时器把已接收消息重新入队。确认不明的发送保留记录并停止重放；重启也不自动重发这类消息。

区分回合交付与业务完成：`turnStatus='completed'` 表示本轮已交付正文；`completionState='incomplete'|'needs_user'` 分别显示“尚未完成”与“等你处理”。结构化的未完成正文不会再被包装成“暂时未能收到回复”。仅对旧版本精确的结构化误报前缀修复消息投影，原执行记录与操作证据保留。

ACP 的一次 `session/prompt` 返回，不一定代表原生后台子任务与其唤醒回合已经交付。驱动通过原生子任务记录和结构化 `pending` 状态持有同一个逻辑回合，继续订阅后续通知，保留 MCP 与工具权限；等既有子任务唤醒并完成最终交付后才清理。该规则同时在本机与远端节点执行，不重新发送用户任务，不重复启动图片生成或外部发布。没有完整后台用量回执时显示为不可观测，不把首个前台响应的用量当成整个任务消耗。

---

## §0 核心设计目标与 5 条产品级铁律

### 设计定位
在 DuolaWork 中，**宿主机是执行物理边界，会话（包括主会话与 Mate）是工作逻辑单元**：
- 用户可以在同一个**主会话**里随时把对接 Agent 从本机 Mac（如 `Codex` / `Claude` / `Gemini (本机)`）切换到云端 VPS（如 `Gemini2VPS` / `Gemini3VPS`），再随时切回；
- 用户也可以在同一会话家族下打开**多个 Mate**，每个 Mate **本身就是独立的一等会话**，有自己的对话流、自己的活跃 Agent 与原生会话上下文；工作区绑定**默认跟随主会话在当前宿主上的工作目录**，但也允许 Mate **独立改绑、解绑或一键恢复跟随主会话**，且**任意两个活跃对话（主会话 ↔ Mate、Mate A ↔ Mate B）在并发或交替工作时互不覆盖配置、互不踩文件**。

### 5 条不可突破的产品级铁律
1. **Mate 是一等独立会话**：与主会话共享「协作空间资料 / 家庭待办 / 转发与监听」，但拥有独立的 Agent 归属、独立的 `nativeSessionId`、独立的按宿主工作区覆盖槽位。
2. **默认跟随 + 独立覆盖 + 严格双向隔离**：
   - 未单独设置过工作区的 Mate（`inherit` 态），动态继承主会话在**同一执行宿主**下的工作区绑定；
   - 一旦 Mate 显式改绑目录（`bound` 态）或显式解绑清空（`unbound` 态），它就彻底独立：**改 Mate 绝不反向修改主会话，改主会话绝不覆写已独立改过的 Mate**；随时可一键「恢复跟随主会话」回到 `inherit` 态；
   - 主会话与 Mate 若落在同一目录执行代码修改，在存在任意 Mate 参与或第二会话共享同一 `(hostKey, path)` 时，所有写回合统一运行在受管执行副本中（起步包含未提交改动，按 `baseSha256` 原子校验交回，同文件并发冲突生成 `.conflict-*` 并保留双方改动），绝不互相踩烂工作区文件或 `git index.lock`。
3. **按执行宿主记忆工作区（Host-Keyed Bindings）**：工作区绑定由 `(hostKey, path)` 唯一定义（`hostKey = 'local' | nodeId`）。同一会话在 Mac 绑 `/Users/duola/Desktop/Xduola`，在 VPS 绑 `/srv/duolawork/workspaces/DuolaWork`，切换 Agent 时自动切换到目标宿主记住的目录，**永不互相顶掉**。
4. **单一真相源与全端入口收口**：会话顶栏、移动端顶栏、协作空间「资源」页、空会话引导页全部统一调用同一套工作区 API 与 `WorkspaceDirectoryDialog`；废除漏传 `workspaceNodeId` 的裸 `PATCH /api/v2/threads/:id` 路径。
5. **浏览白名单 = 执行白名单，交互零报错兜底，节点配置产品内自闭环**：`node-runner` 的回合执行期 `cwd` 与目录浏览共用同一套物理路径白名单策略（修复 `.github` 等合法 `.` 开头子目录误杀，并在选目录列表中提前标记当前 Agent 账号不可读写的目录）；用户切换宿主机尚未选目录或历史目录失效时，**普通对话绝不抛错阻断发消息**——自动切入目标宿主的受管默认独立空间执行，仅通过温和引导条提示关联目录，同时向 Agent 注入 1 行客观环境状态说明防幻觉；云节点配对默认开箱开启持久工作区根目录，产品内支持在线管理开放根目录、新建文件夹与一键解绑。

---

## §1 现状审计结论与根因映射

下表对照审计阶段在 `fcc7ade` 中实锤的 7 项补丁式隐患，并标明本方案中每项的根治位置：

| # | 现状问题 | 代码证据 | 本方案根治章节 |
|---|---|---|---|
| **P0-1** | `v2_threads` 只存 1 套 `workspace_path + workspace_node_id`，Mac ↔ VPS 切换互相覆盖；Mate 选目录会直接篡改主对话绑定（`const workspaceThread = thread.workspacePath ? thread : mainThread`） | [app.ts#L3165-L3224](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts#L3165-L3224) | **§2.2 Schema**（`v2_thread_workspace_bindings`）+ **§2.3 状态机** |
| **P0-2** | 前端只检查 `Mac → VPS` 不匹配（`currentOwner?.driverKind === 'remote-node'`）；**VPS 目录 → 切回本机 Codex/Claude** 完全不提示，发消息才 `409` | [App.tsx#L3296-L3298](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/App.tsx#L3296-L3298) | **§2.4 跨宿主对称语义** + **§5.2 双向提示条** |
| **P0-3** | VPS 配对默认关闭 `allowWorkspaceBrowse`，开放根目录靠手工 SSH 改 JSON，且弹窗无节点标识、无新建目录、无解绑回空白 | [node-runner/index.ts#L1200-L1201](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L1200-L1201) | **§4.2 RPC / 在线配置** + **§5.3 统一弹窗与节点管理 UI** |
| **P1-1** | 协作空间「资源」页未改造：标题写死「本机工作目录」，在 VPS 会话点「选择目录」弹出 Mac Finder，「手动输入」调用裸 `PATCH` 漏传 `workspaceNodeId` | [CollaborationSpacePanel.tsx#L2308-L2356](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/CollaborationSpacePanel.tsx#L2308-L2356)、[App.tsx#L2676-L2729](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/App.tsx#L2676-L2729)、[App.tsx#L3038-L3046](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/App.tsx#L3038-L3046) | **§4.1 统一 API** + **§5.4 资源页收口** |
| **P1-2** | `node-runner` 浏览目录校验白名单但**真正运行回合 `workingDirectory()` 完全不查白名单**；且 `isWithinRoot` 用 `part.startsWith('.')` 误杀 `.github` 等合法目录 | [node-runner/index.ts#L646](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L646)、[node-runner/index.ts#L965-L979](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L965-L979)、[workspace-directories.ts#L6-L9](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/workspace-directories.ts#L6-L9) | **§4.3 统一安全策略模块** |
| **P1-3** | `tasks-fsm` 丢弃 `workspaceNodeId` 直接把远端路径交给本机 `git worktree`；`workmates.ts` 直接用字符串路径调本机 `fs`；`POST /api/v2/threads` 不按宿主区分项目根目录 | [tasks-fsm.ts#L205-L207](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/tasks-fsm.ts#L205-L207)、[tasks-fsm.ts#L671-L691](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/tasks-fsm.ts#L671-L691)、[workmates.ts#L83-L92](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workmates.ts#L83-L92)、[app.ts#L2811-L2814](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts#L2811-L2814) | **§3 隔离架构与周边子系统适配** |
| **P2-1** | 现网 `T15 (xduola)` 仍绑越界临时路径 `/var/tmp/duolawork-project.1cPBENP3/DuolaWork`；桌面 `4.1.0` 与 Android `4.1.15` 版本漂移 | 本地 DB 实查、[package.json](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/package.json)、[mobile/package.json](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/mobile/package.json) | **§6 Phase 4 现网迁移与统一发布 `4.2.0`** |

---

## §2 领域模型、SQLite Schema 与解析规则

### 2.1 核心 TypeScript 类型设计（`src/shared/types.ts`）

```ts
/** 执行宿主机唯一键：本机 Mac 控制面固定为 'local'，云端/外部节点为其 nodeId */
export type WorkspaceHostKey = 'local' | (string & {});

/** 单个 (会话, 宿主机) 槽位上的显式持久化记录 */
export type WorkspaceBindingMode = 'bound' | 'unbound';

export interface HostWorkspaceBinding {
  threadId: string;
  hostKey: WorkspaceHostKey;
  mode: WorkspaceBindingMode; // 'bound' = 绑定了具体路径；'unbound' = 在该宿主机显式固定使用空白隔离空间（隐藏温和提示条；对 Mate 同时脱离主会话继承）
  workspacePath: string | null;
  workspaceStrategy: 'root' | 'worktree' | 'existing_worktree';
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  updatedAt: string;
}

/** 结合主会话、项目默认与跨宿主状态后的有效解析结果 */
export type WorkspaceResolutionSource =
  | 'self'              // 当前会话在该宿主机有显式 bound 记录
  | 'inherited_main'    // 当前会话是 Mate，无自身记录，动态继承主会话同宿主的 bound 记录
  | 'explicit_unbound'  // 当前会话在该宿主机显式固定为独立空白空间，不再提示也不再继承主会话
  | 'scratch';          // 当前会话在当前宿主及所有宿主都没有绑定（纯空白对话）

export type WorkspaceCompatibilityStatus =
  | 'ready'             // 当前宿主绑定可用（或已明确设为独立空白空间），正常执行且无需打扰提示
  | 'host_unconfigured' // 目标宿主尚未关联目录，但其他宿主有绑定；聊天自动兜底进空白空间不报错，界面展示温和引导条
  | 'root_unavailable'  // 原绑定路径已失效或移出开放根目录；聊天自动自愈兜底进空白空间不报错，界面提示重新选目录
  | 'host_offline'      // 绑定的执行节点当前离线
  | 'unsupported';      // 当前 Agent 类型（如 remote-bridge / webhook）不直接操作工作区目录

export interface ResolvedThreadWorkspace {
  threadId: string;
  isMate: boolean;
  mainThreadId: string;
  targetHostKey: WorkspaceHostKey | null; // 由 activeOwnerMemberId 解析；remote-bridge/webhook 等无文件系统宿主为 null
  targetHostLabel: string;                // 如 "本机 Mac" / "Gemini2VPS ACP"
  effectiveHostKey: WorkspaceHostKey | null;
  effectivePath: string | null;           // 若非 null，则必然属于 targetHostKey
  effectiveNodeId: string | null;         // 等价于 effectiveHostKey === 'local' ? null : effectiveHostKey
  source: WorkspaceResolutionSource;
  compatibility: WorkspaceCompatibilityStatus;
  /** 仅当 compatibility === 'host_unconfigured' 时列出本会话在其他宿主已有的绑定供前端提示 */
  otherHostBindings: Array<{
    hostKey: WorkspaceHostKey;
    hostLabel: string;
    workspacePath: string;
  }>;
  /** 本会话在所有宿主上的显式绑定列表（供 UI 切换/清理展示） */
  allBindings: Array<HostWorkspaceBinding & { hostLabel: string }>;
  canBrowseTargetHost: boolean;
  browseUnavailableReason?: string;
}
```

### 2.2 SQLite Schema 演进与兼容性双写策略（`src/server/db.ts`）

#### 新增三张核心关系表（幂等 `CREATE TABLE IF NOT EXISTS`）

```sql
-- 1. 按 (会话, 宿主机) 存储显式工作区绑定；Mate 的记录与主会话完全分离
CREATE TABLE IF NOT EXISTS v2_thread_workspace_bindings (
  thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  host_key TEXT NOT NULL,                -- 'local' 或 v2_nodes.id
  mode TEXT NOT NULL CHECK (mode IN ('bound', 'unbound')),
  workspace_path TEXT,
  workspace_strategy TEXT NOT NULL DEFAULT 'root',
  worktree_path TEXT,
  branch_name TEXT,
  base_ref TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, host_key)
);
CREATE INDEX IF NOT EXISTS idx_thread_ws_host
  ON v2_thread_workspace_bindings(host_key, thread_id);

-- 2. 按 (项目, 宿主机) 存储项目默认工作区根目录（新建对话时按 Agent 所属宿主自动匹配）
CREATE TABLE IF NOT EXISTS v2_project_workspace_roots (
  project_id TEXT NOT NULL REFERENCES v2_projects(id) ON DELETE CASCADE,
  host_key TEXT NOT NULL,                -- 'local' 或 v2_nodes.id
  workspace_root TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, host_key)
);
CREATE INDEX IF NOT EXISTS idx_project_ws_host
  ON v2_project_workspace_roots(host_key, project_id);

-- 3. 按 (会话, Agent 成员, 工作区作用域) 隔离原生 CLI/ACP 会话游标，避免切目录或跨机后串 cwd / 丢失原目录上下文
CREATE TABLE IF NOT EXISTS v2_member_workspace_sessions (
  thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES v2_members(id),
  workspace_scope_key TEXT NOT NULL,     -- 规范格式：`${hostKey}:${canonicalEffectivePath ?? '@scratch'}`
  native_session_id TEXT,
  bridge_meta_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, member_id, workspace_scope_key)
);
CREATE INDEX IF NOT EXISTS idx_member_ws_session_lookup
  ON v2_member_workspace_sessions(thread_id, member_id, updated_at DESC);
```

#### 向后兼容双写投影、游标隔离与存量迁移规则
1. **`v2_threads` 投影字段保留，但降级为只读缓存投影**：
   - 保留 `v2_threads.workspace_path`、`workspace_node_id`、`workspace_strategy`、`worktree_path`、`branch_name`、`base_ref` 列与 `ThreadRecord` 返回字段，确保旧移动端与现有只读展示（侧栏、空态卡片）无缝读取；
   - 任何写入都必须走统一的 `WorkspaceService`：更新 `v2_thread_workspace_bindings` 后，立即按当前 `activeOwnerMemberId` 对应 `hostKey` 重新解析，并同步投影回 `v2_threads.workspace_path` / `workspace_node_id`（如果是 `host_unconfigured` / `explicit_unbound` / `scratch`，则投影为 `workspace_path = NULL, workspace_node_id = NULL`，防止旧宿主路径继续污染新宿主）。
2. **原生会话游标按 `(threadId, memberId, workspaceScopeKey)` 隔离（[src/server/db.ts#L325-L333](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/db.ts#L325-L333)）**：
   - 现有 `v2_handoff_cursors` 以 `(thread_id, member_id)` 为主键，无法区分同一对话在不同目录/不同宿主机下的多个 `native_session_id`；
   - 保留 `v2_handoff_cursors` 继续承载对话消息同步游标（`last_seen_seq` / `context_epoch` / `delivered_revisions_json`），并把**当前活跃工作区**的 `native_session_id` 与 `bridge_meta_json` 镜像到 `v2_handoff_cursors` 以兼容旧路径；
   - `ThreadEngine` 与 `node-runner` 的 `scopeKey` 统一使用 `workspaceScopeKey = ${hostKey}:${canonicalEffectivePath ?? '@scratch'}`（`threads.ts` 构造为 `thread:${thread.id}:${member.id}:${sha12(workspaceScopeKey)}`）：目录 A → 目录 B → 切回目录 A（或 Mac ↔ VPS 往返）时，各自独立续接、**绝不跨目录复用错误 `cwd` 的原生进程，也不丢原目录已积累的原生上下文**。
3. **`v2_projects` 镜像同步**：
   - `v2_projects.workspace_root` 与 `v2_project_workspace_roots(project_id, 'local')` 保持双向镜像同步。
4. **一次性幂等迁移逻辑（`db.ts` 初始化阶段，由 `schema_meta` 版本开关保护，仅跑一次）**：
   - **项目迁移**：将所有非空 `v2_projects.workspace_root` 写入 `v2_project_workspace_roots(project_id, 'local', workspace_root)`；
   - **严苛同机宿主归一化（禁止按 `kind = 'local'` 盲目合并）**：在 [src/server/node-hub.ts#L193](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/node-hub.ts#L193) 中，任意第二台独立配对的电脑也会选择 `kind = 'local'`。因此**所有 `v2_nodes`（无论 `kind = 'cloud'` 还是 `kind = 'local'`）默认全部保留各自 `host_key = node.id`**；仅当同时满足 **4 个全部成立条件** 时，才将历史 `v2_threads.workspace_node_id` 归一化为控制面 `'local'`：① 控制面未开启云模式（`!DUOLAWORK_CLOUD_MODE`）；② `node.kind === 'local'`；③ `node.hostName === os.hostname()`（确认为同一台物理机上的伴随节点）；④ `fs.existsSync(workspace_path)` 在当前控制面本机成立。其余所有 `local` 节点与全部 `cloud` 节点一律保留原 `node.id`；
   - **对话与原生游标迁移**：对所有 `workspace_path IS NOT NULL` 的 `v2_threads` 行，写入 `v2_thread_workspace_bindings(id, hostKey, 'bound', workspace_path, ...)`；同时把现有 `v2_handoff_cursors` 中的非空 `native_session_id` / `bridge_meta_json` 按迁移后的 `workspace_scope_key` 种子写入 `v2_member_workspace_sessions`；
   - **现网问题路径隔离标注与安全清理前提**：如果某条迁移后的节点绑定路径不在该节点当前 `allowedWorkspaceRoots` 内（例如 `T15` 的 `/var/tmp/duolawork-project.1cPBENP3/DuolaWork`），不静默删除，待 `resolveThreadWorkspace()` 时明确返回 `compatibility: 'root_unavailable'` 提示重新选定正式目录；**历史 VPS `/var/tmp/duolawork-project.*` 目录的磁盘清理（§6 Phase 4），必须在重绑之后经全库零引用校验确认 `v2_threads`、`v2_thread_workspace_bindings`、`v2_tasks`（`spec_json`）、`v2_task_steps`、`v2_dispatch_attempts`、`v2_workmate_watches`、`v2_workmate_conflicts` 均已无任何引用后方可执行**。

### 2.3 Mate 继承、独立覆盖与解绑状态机

```mermaid
flowchart TD
    M0["Mate 请求当前宿主机 hostKey 的工作区"] --> Q1{"v2_thread_workspace_bindings\n是否存在 (mateId, hostKey)?"}
    Q1 -- "有: mode = 'bound'" --> R1["source = 'self'\n使用 Mate 自身独立路径\n(完全不受主会话变动影响)"]
    Q1 -- "有: mode = 'unbound'" --> R2["source = 'explicit_unbound'\n使用 hostKey 的空白隔离目录\n(已解绑，不再跟随主会话)"]
    Q1 -- "无记录 (默认跟随态)" --> Q2{"主会话在同宿主 hostKey\n的绑定状态?"}
    Q2 -- "mode = 'bound'" --> R3["source = 'inherited_main'\n动态继承主会话该宿主目录\n(执行期仍与主会话隔离)"]
    Q2 -- "mode = 'unbound'" --> R2M["source = 'explicit_unbound'\ncompatibility = 'ready'\n跟随主会话在该宿主走空白空间(无提示条)"]
    Q2 -- "无记录" --> Q3{"本会话家族在该宿主\n以外的其他宿主有绑定?"}
    Q3 -- "有" --> R4["source = 'scratch'\ncompatibility = 'host_unconfigured'\n自动兜底可发消息 + 展示温和引导条"]
    Q3 -- "无" --> R5["source = 'scratch'\ncompatibility = 'ready'\n直接使用目标宿主空白隔离目录"]
```

**操作行为真值表（保证“改 Mate 不影响主会话、改主会话不覆盖已独立 Mate、主/Mate 切空白均显式持久化”）**：

| 用户当前位置 | 用户操作 | 数据库写入 `v2_thread_workspace_bindings` | 对主会话影响 | 对其他 Mate 影响 | 对已独立 Mate 影响 | 对继承态 Mate 影响 |
|---|---|---|---|---|---|---|
| **主会话** | 选择目录 `/srv/a` | Upsert `(mainId, hostKey, 'bound', '/srv/a')` | 立即切换 | — | **无影响（保持独立）** | **自动同步继承 `/srv/a`** |
| **主会话** | 清除当前宿主绑定 / 点「不再提示（固定用空白空间）」 | **Upsert `(mainId, hostKey, 'unbound', NULL)`** + 投影清零 | 立即回空白 `ready` 态，不再弹引导条 | — | **无影响（保持独立）** | 跟随回当前宿主空白 `ready` 态 |
| **主会话** | 清空所有电脑绑定（可选完整重置） | `DELETE WHERE thread_id = mainId` + 投影清零 | 彻底回归纯空白 `scratch` 会话 | — | **无影响（保持独立）** | 跟随回空白或提示态 |
| **Mate** | 选择目录 `/srv/b`（或新建后选定） | Upsert `(mateId, hostKey, 'bound', '/srv/b')` | **绝对零影响** | **零影响** | — | — |
| **Mate** | 点击「清除绑定（用空白目录）」 | Upsert `(mateId, hostKey, 'unbound', NULL)` | **绝对零影响** | **零影响** | — | — |
| **Mate** | 点击「恢复跟随主会话」 | `DELETE (mateId, hostKey)` | **绝对零影响** | **零影响** | — | 自身重新变为 `inherit` |

> **关键设计（`unbound` 持久化 vs 单行删除 `DELETE` 的唯一语义）**：
> - **主会话与 Mate 在当前宿主选择固定空白空间时，一律持久化写入 `mode = 'unbound'`（`workspace_path = NULL`）**！对主会话而言，这会记住「用户已知悉并在本机明确使用空白空间」，使 `compatibility` 转为 `'ready'`、收起引导提示条（即便其他宿主还绑着目录）；对 Mate 而言，写入 `'unbound'` 还能防止它下一秒按 `inherited_main` 继承回主会话。
> - **单行 `DELETE (threadId, hostKey)` 严格只保留给 Mate 的「恢复跟随主会话」**（以及主会话明确执行「清空全部宿主机绑定」的全表删除动作）。

> **主会话自身解析顺序**：先查 `(mainId, hostKey)`——若为 `'bound'` 则 `source='self'`；若为 `'unbound'` 则 `source='explicit_unbound', compatibility='ready'`；若无记录，再检查家族其他宿主是否存在 `'bound'`（有则 `host_unconfigured`，无则 `scratch`）。

### 2.4 跨宿主机切换、目录失效的零报错自动兜底（Mac ↔ VPS 完全对称）

无论从 **Mac → VPS**，还是从 **VPS → Mac**，采用完全相同的判定逻辑与**交互聊天永不报错拦发送**原则：

1. **情况 A · 目标宿主已配置（`compatibility === 'ready'` 且 `effectivePath !== null`）**：
   - 例如：你在 `T15` 既绑过 Mac `/Users/duola/Desktop/Xduola`，又绑过 `Gemini2VPS` `/srv/duolawork/workspaces/DuolaWork`。
   - 从 `Gemini3VPS` 切回 `Codex` 时，前端与后端自动解析出 `targetHostKey = 'local'`、路径 `/Users/duola/Desktop/Xduola`，顶栏无痛切回 `本机 · Xduola`，**直接可发消息，零打扰**。
2. **情况 B · 目标宿主尚未关联目录，但会话在其他宿主已有绑定（`compatibility === 'host_unconfigured'`）**：
   - 例如：你新建了一个只绑在 VPS `/srv/duolawork/workspaces/NewApp` 的对话，现在把 Agent 切到了本机 `Codex`（此时会话没有 `'local'` 绑定）；反之亦然。
   - **零报错兜底行为**：
     - **直接可发消息**：用户不点按钮直接输入发送时，**后端 `ThreadEngine` 绝不抛错误拦发送**，自动落入 `{targetHostKey}` 的受管独立默认空间（本机临时工作区 / 节点 `~/.duolawork-node/scratch/<scope>`）正常执行，不把另一个宿主的旧路径硬塞进当前 `cwd`；
     - **防 Agent 幻觉的 1 行事实注入**：在该兜底回合上下文注入 1 行客观环境声明：`[当前执行环境：{targetHostLabel} 默认独立空间；本会话在其他宿主绑定了 {otherHostPath}，当前尚未关联此机器目录。若用户明确要求读写原项目文件，请温和提示其点顶部关联目录]`；
     - **界面温和引导**：顶栏柔和显示 `选择本机目录` / `选择 VPS 目录`，输入框上方展示一行非阻塞提示条：**「当前在 {targetHostLabel} 默认空间运行（未关联项目目录；另在 {otherHostLabel} 绑有 {oldFolder}）」**，配 `[选择目录]` 和 `[不再提示]`（点后写入 `mode = 'unbound'`，立即转入 `ready` 并永久收起该宿主提示条）。
3. **情况 C · 纯空白对话（所有宿主都无绑定）**：
   - `compatibility === 'ready'`, `source === 'scratch'`, `effectivePath === null`：从 Mac 切到任何 VPS 或切回本机，零弹窗零打扰，直接在目标宿主的独立默认空间执行。
4. **情况 D · 历史目录失效 / 被移出开放根目录（`compatibility === 'root_unavailable'`）**：
   - **交互聊天自愈兜底**：同样**绝不报错废掉对话或拦着不让发消息**，自动以目标宿主受管默认独立空间执行当前对话，顶栏与提示条温和引导「原绑定目录已失效，已安全运行在默认空间，可点此重选目录」。
5. **需要明确阻断的唯一边界（与用户日常聊天区分）**：
   - **自动化后台代码任务步骤（`tasks-fsm.ts`）**：当任务明确指定了项目代码仓库而宿主目录失效或被撤销时，暂停该自动化步骤进入 `waiting_user` 等待确认（避免无人值守代码任务在错误空目录盲写）；
   - **弹窗显式选目录保存（`PUT /workspace-directory`）**：用户主动选了一个当前 Agent 账号没有读写权的目录时，立即返回 `403` 提示替换目录，不把坏配置写进库。

---

## §3 主会话与 Mate 的执行隔离架构（Isolation Architecture）

### 3.1 四层隔离边界图

```mermaid
flowchart LR
    subgraph Family["对话家族共享层 (按 mainThreadId 共享)"]
        Space["协作空间资料\n(文档 / 文件 / 链接)"]
        Todos["家庭共享待办\nv2_thread_todos"]
        Flows["WorkMate 转发 / 监听唤醒\nv2_workmate_flows & watches"]
    end

    subgraph Session["一等会话独立层 (每个主会话 / 每个 Mate 各自独立)"]
        Owner["独立 activeOwnerMemberId\n与独立 nativeSessionId 游标"]
        Binding["独立 Host-Keyed 工作区解析\nv2_thread_workspace_bindings"]
        Exec["独立执行沙箱 cwd\n(Worktree / 受管副本 / 临时目录)"]
    end

    Family --- Session
```

### 3.2 同目录并发执行副本、版本基线与冲突保留契约（Zero-Race Isolation & `4 × 2` 矩阵）

#### 消除“首位直接改原目录、后者开 Worktree”的竞态：四步确定性契约
沿用并发扬 [workmate-workspace.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workmate-workspace.ts) 的写时复制与冲突保留语义，并在云节点新增同构引擎 `src/node-runner/workspace-stage.ts`，对本机与远端节点制定同一套四步契约：

1. **执行模式判定与租约门闩（Active Directory Lease Gate）**：
   - 控制面（本机目录）与 `node-runner`（节点目录）按规范化的 `(hostKey, canonicalRootPath)` 维护**目录执行租约**：`direct`（独占直跑）vs `staged`（受管副本）及目录发布互斥锁。
   - 仅当**只读回合**，或**单一主会话独享该工作区**（无任何 Mate 拥有该目录绑定/继承、无 Mate 消息/流转/监听/任务、且无其他对话同时间绑定到同一路径）时，才允许进入 `direct` 模式零拷贝运行；
   - **一旦进入多会话共享场景（包含主会话 ↔ Mate 各自运行，或任何多路同目录场景）**：主会话与 Mate **一律对等进入 `staged` 隔离副本，不区分“先来直写、后到建树”**；若此前恰好有一个独占 `direct` 回合正在跑而另一对话切入同目录发起写回合，**第二回合在准备副本前必须先排队等待在途 `direct` 回合完成落盘并释放租约，随后所有活跃会话均在基于最新真实目录状态拍出的 `staged` 副本中起跑**——彻底消灭「后者错过前者未提交改动」的竞态。
2. **从哪个版本起步（Deterministic Baseline Snapshot）**：
   - **Git 仓库**：基于当前 `HEAD` 创建受管 `git worktree`（本机由 `WorktreeManager` 管理，节点由 `node-runner` 管理在 `~/.duolawork-node/worktrees/<scopeHash>`），并**完整抽取并叠加 `root` 当前所有未提交追踪改动（`git diff HEAD --binary`）及未追踪业务文件（`COPYFILE_FICLONE`）**；记录涉及或随后被修改文件的起始基线哈希 `base: Map<relPath, sha256 | 'deleted'>`。
   - **非 Git 目录**：按 `COPYFILE_FICLONE` 跳过构建缓存创建全量独立文件副本，记录所有文件起始 `baseSha256` 列表。
   - **保证**：进入副本时，原目录里**早已存在的未提交脏改动对双方均 100% 可见**，不会出现从陈旧 `HEAD` 起步吞掉已有未提交工作的问题。
3. **改动怎么交回（Atomic Compare-and-Publish under Per-Root Mutex）**：
   - 回合结束取得 `(hostKey, canonicalRootPath)` 发布互斥锁后，逐一比对副本当前版本与 `base`：未改动的跳过；发生修改的文件校验 `root` 现存文件哈希是否仍等于本副本起步的 `baseSha256`。若一致（或双方修改不同文件），通过同目录临时文件 + 原子 `rename` 交回 `root`；删除操作仅在 `root` 仍等于 `baseSha256` 时生效，否则保留原文件并标注 `deletionConflict`。
4. **冲突留在哪里 & 途中重启恢复（Conflict Preservation & Crash Recovery）**：
   - **同文件并发冲突**：当 A、B 两路从同一 `base` 起步修改**同一个文件**时，先发布方 A 正常写回 `root` 原路径；后发布方 B 发布时检测到 `root` 当前哈希 ≠ `base` 哈希，**绝不强行覆盖，也绝不丢失改动**——直接把 B 的完整产物写入同目录 **`<name>.conflict-<writer>-<shortId><ext>`**，写入 `v2_workmate_conflicts`（远端节点随 `turn.result` 的 `publishedFiles` 上报控制面入库），在界面「共享文件冲突」弹窗供用户逐行对比合并。
   - **途中重启恢复（进程 / Node 重启）**：派生 Agent 前先持久化阶段清单（本机写入 `v2_settings` 的 `workmate.stage:<attemptId>`；节点写入 `~/.duolawork-node/stages/<attemptId>.json`），发布完毕后再删除并清理 worktree/副本。若服务端或 `node-runner` 在回合途中断电重启：重启扫描未闭合 stage 记录——若副本有未交回改动则走 `retainDraft`（标记草稿保全错误、保留可读路径供人工/重跑比对、**绝不半途污染 `root` 或重复生成 `.conflict-*`**）；若副本无任何改动则直接幂等回收孤儿 worktree/目录。

#### 全场景 `4 × 2` 文件系统隔离矩阵

| 工作区场景 | 本机宿主机（`hostKey === 'local'`） | 远端节点（`hostKey === nodeId`，如 VPS） |
|---|---|---|
| **1. 主会话与 Mate 各自绑了不同目录** | 各自直接运行在自己绑定的 `effectivePath` 上，天然物理隔离；不触发副本拷贝 | 各自直接运行在自己绑定的 `effectivePath` 上；`node-runner` 按各自目录做同源白名单校验 |
| **2. 主会话与 Mate 落到不同宿主机** | 一个在 Mac `effectivePath` 执行，另一个在 VPS `effectivePath` 执行 | 同左，双方物理隔离，协作成果通过协作空间文档 / `chat` 消息流转 |
| **3. 主会话与 Mate 同宿主机 + 同一个 Git 仓库** | 共享场景下**所有写回合（含主与 Mate）统一走独立受管 Git Worktree + 未提交脏改动叠加 + 冲突保留**；仅纯独享无 Mate 时走零拷贝 `direct` 且新参与者进入必须先等在途 `direct` 落盘 | **同构节点引擎 `src/node-runner/workspace-stage.ts`**：共享场景下主/Mate 各自跑在 `~/.duolawork-node/worktrees/<attemptId>`，同样叠加脏改动、`baseSha256` 原子交回与 `.conflict-*` 上报入库；单主独享才走 `direct` |
| **4. 主会话与 Mate 同宿主机 + 同一个非 Git 目录** | 共享场景统一走 `stageWorkMateWorkspaceAsync` `COPYFILE_FICLONE` 副本 + `baseSha256` 发布 + `.conflict-*` | 同构拷贝副本 + `baseSha256` 发布互斥锁 + `.conflict-*` 上报控制面入库，双端行为一致 |

### 3.3 全量后端消费方一次性同步收口 `hostKey`

依据现网代码审计，**所有**直接读取 `thread.workspacePath` / `thread.workspaceNodeId`（或强制把 Mate 跳转回 `mainThreadId`）的后端模块必须在 **Phase 1 一次性全部切齐到 `WorkspaceService.resolveThreadWorkspace(threadId)`**，严禁留下「工作区已切、工具仍在读主会话/本机旧字段」的半迁移窗口：

1. **对话引擎与排队（[src/server/threads.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/threads.ts)、[src/server/thread-queue.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/thread-queue.ts)）**：
   - 发消息、续跑、重连排队出队均统一先解析一次 `ResolvedThreadWorkspace`，同一份快照同时喂给原生会话初始化（`ensureNativeSession` / `turn.session`）、MCP 环境、与实际派发（`turn.dispatch`）。
2. **任务系统（[src/server/tasks-fsm.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/tasks-fsm.ts#L663-L691)）**：
   - `TaskSpec` 新增 `workspaceHostKey?: WorkspaceHostKey | null`（默认取立项时源会话 `resolveThreadWorkspace(thread.id)` 的 `(effectiveHostKey, effectivePath)`）；执行步骤时校验 `worker` 宿主与 `task.spec.workspaceHostKey` 一致，不匹配或目标宿主目录已失效/被撤销时清晰进入 `waiting_user`，绝不拿远端路径调用本机 `git worktree`。
3. **WorkMate 引擎（[src/server/workmates.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workmates.ts)）**：
   - 将 `workspacePath(threadId)` 升级为 `resolveWorkspace(threadId)`；`stagingWorkspacePath`、`workspaceRead`、`workspaceWrite`、`snapshot`、`watchBody` 在 `effectiveHostKey !== 'local'` 时禁调本机 `fs`，且按**被监听目标回合实际使用的工作区**抓取文件变化（覆盖已独立改绑的 Mate）。
4. **委派与会话列表工具（[src/server/delegations.ts#L70-L122](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/delegations.ts#L70-L122)、[src/server/thread-tools.ts#L307-L322](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/thread-tools.ts#L307-L322)）**：
   - `delegations.ts` 的 `availableMembers()` 与 `delegate()` 改读 `resolveThreadWorkspace(parentThreadId)`（覆盖独立 Mate 自身宿主与路径并过滤对应成员）；`thread-tools.ts` 中 `thread_list` 停止对所有 Mate 硬编码返回 `main.workspacePath`，改为返回每个 Mate 各自解析出的 `effectivePath` / `hostKey` / `source`。
5. **协作空间文件浏览 `/workspace-files` 与 Git 接口 `/git/*`（[src/server/app.ts#L3116-L3135](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts#L3116-L3135)、[src/server/app.ts#L3804-L3840](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts#L3804-L3840)）**：
   - **摘除 `this.workmates.mainThreadId(...)` 强行跳转**！`/workspace-files` 直接解析目标 `threadId` 自身 `ResolvedThreadWorkspace`（继承态会自动解出主会话目录；已独立改绑 `self` 或解绑 `explicit_unbound` 的 Mate 则浏览自己的目录或空态），并对任意在线 `effectiveHostKey === nodeId` 直接通过 `nodeHub` 代理浏览；`/git/*` 对已独立改绑或 `worktree` 的 Mate 直接操作自身目录（仅 `remote` 时诚实返回受限提示）。
6. **周边开发与控制工具全量切换**：
   - [src/server/development-tools.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/development-tools.ts)（有活跃 `staging.cwd` 时优先指向当前副本）、[src/server/terminals.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/terminals.ts)、[src/server/pull-requests.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/pull-requests.ts)、[src/server/issues.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/issues.ts)、[src/server/debug-tools.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/debug-tools.ts)、[src/server/project-scripts.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/project-scripts.ts) 全部改为读取 `WorkspaceService.resolveThreadWorkspace(threadId)`，本机专属工具仅在 `effectiveHostKey === 'local'` 时启用。
7. **项目新建对话（[src/server/app.ts#L2799-L2815](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts#L2799-L2815) & [src/server/threads.ts#L357-L372](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/threads.ts#L357-L372)）**：
   - `createWorkspaceThread` 先根据 `activeOwnerMemberId` 解析目标 `hostKey`，仅从 `v2_project_workspace_roots(projectId, hostKey)` 读取该宿主的默认目录，绝不把 Mac 的 `project.workspaceRoot` 塞进新建 VPS 对话里。

---

## §4 统一 API 契约、Node RPC 与安全边界

### 4.1 统一控制面 REST API

所有界面端（桌面 / 手机 Web / App）全部收口到以下接口，彻底废除各自拼装逻辑：

1. **`GET /api/v2/threads/:id/workspace`**
   返回 `ResolvedThreadWorkspace`（含当前宿主解析结果、继承来源 `source`、兼容状态 `compatibility`、所有宿主的历史绑定列表 `allBindings`）。
2. **`GET /api/v2/threads/:id/workspace-directory?path=&hostKey=&memberId=`**
   - `hostKey` / `memberId` 可选（默认按当前 `activeOwnerMemberId` 解析）。
   - 若节点存在多执行账号（如 `Gemini2VPS` vs 回环 SSH 的 `Gemini3VPS`），列出子目录时顺带探测并在 `entries` 中直接返回**该目标账号是否可读写/进入**，让前端选择器**提前置灰不可用目录并显示原因**，绝不让用户先选完再报错：
     ```json
     {
       "hostKey": "node_cloud_2a5df694-c",
       "hostLabel": "Gemini2VPS ACP",
       "memberId": "member_gemini3vps",
       "canCreateFolder": true,
       "path": "/srv/duolawork/workspaces/DuolaWork",
       "home": "/srv/duolawork/workspaces",
       "roots": ["/srv/duolawork/workspaces"],
       "parent": "/srv/duolawork/workspaces",
       "entries": [
         {
           "name": "src",
           "path": "/srv/duolawork/workspaces/DuolaWork/src",
           "accessible": true
         }
       ]
     }
     ```
3. **`POST /api/v2/threads/:id/workspace-directory/mkdir`**
   - 请求：`{ "hostKey": "node_cloud_...", "parentPath": "/srv/duolawork/workspaces", "name": "new-project" }`
   - 校验目录名非法字符（禁止空、`/`、`\`、`..`、控制字符、NUL），经同一套白名单验证 `parentPath` 后安全创建目录；在共用组权限下（如继承父目录 SGID / 组读写位）保留可协作权限，返回 `{ path, created: true }` 并刷新列表。
4. **`PUT /api/v2/threads/:id/workspace-directory`**（**唯一写工作区绑定的标准接口**）
   - 请求：
     ```json
     {
       "memberId": "member_gemini3vps",
       "hostKey": "node_cloud_2a5df694-c",
       "mode": "bound",
       "path": "/srv/duolawork/workspaces/DuolaWork",
       "alsoBindProject": false
     }
     ```
   - `mode` 四选一（**主会话与 Mate 切空白行为完全对称持久化**）：
     - `'bound'`：绑定到 `path`——必须先通过目标宿主白名单与**按目标 `memberId` 真实执行账号身份进行的读写/进入权限探测（`member.probe_workspace`）**！若 `alsoBindProject: true` 且当前为**主会话**，同步更新 `v2_project_workspace_roots(projectId, hostKey)`；
     - `'unbound'`：清除该宿主绑定并强制固定为空白隔离空间——**对主会话和 Mate 一律 `Upsert (threadId, hostKey, 'unbound', NULL)`**（主会话以此记住已确认空白空间、收起跨宿主引导提示条；Mate 以此永久脱离主会话继承）；
     - `'inherit'`：**仅 Mate 允许**——`DELETE (mateId, hostKey)` 恢复动态跟随主会话；
     - `'reset_all'`：**仅主会话允许**——`DELETE WHERE thread_id = mainId`，清空该主会话在所有宿主机的显式记录回到纯空白 `scratch`。
   - 并发防护：校验 `latest.activeOwnerMemberId === memberId`，且 `path` 物理存在于 `hostKey` 白名单内并具备目标成员权限；**不再静默写入未经验证或目标账号无权限的路径**。
   - 响应：返回更新后的完整 `ResolvedThreadWorkspace` 及同步投影字段，并推送 SSE 事件 `thread.updated`。
5. **收紧 `PATCH /api/v2/threads/:id`**（[app.ts#L3239-L3274](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts#L3239-L3274)）：
   - 剥离客户端通过通用会话属性 `PATCH` 直接注入任意 `workspacePath` / `workspaceNodeId` 的后门；全端迁移完毕后统一返回 `400`，工作区写操作一律走 `PUT /api/v2/threads/:id/workspace-directory`。
6. **`PATCH /api/v2/nodes/:id/workspace-roots`**（产品内在线管理节点开放根目录，**严格权限与红线管控**）：
   - 请求：`{ "allowWorkspaceBrowse": true, "allowedWorkspaceRoots": ["/srv/duolawork/workspaces"] }`
   - **权限限制**：严格限定为**控制面管理员/本机登录态**调用；一律拒绝 `ScopedTurnClaims` 等 Agent 会话凭证或未授权只读会话调用（返回 `403`）。
   - **节点硬防线与拒绝列表**：节点端支持 `lockWorkspaceRoots: true` 本地开关（开启时拒绝任何远程修改开放根目录）；同时对新增根目录强制校验非系统敏感目录黑名单——严禁开放 `/`、`/etc`、`/root`、`/var`、`/proc`、`/sys`、`/boot`、`/dev`、`~/.ssh`、`~/.gnupg` 以及 DuolaWork / runner 自身凭证配置目录。
   - **根目录被撤销时的排队与在途行为**：一旦某路径从 `allowedWorkspaceRoots` 移除，`thread-queue.ts` 出队校验与 `tasks-fsm.ts` 派发前重算 `ResolvedThreadWorkspace` + 节点 `workingDirectory()`——**交互聊天**不报错中断，直接切入目标宿主默认空白空间继续运行（状态标记 `root_unavailable` + 温和重选引导）；**自动化代码任务步骤（`tasks-fsm.ts`）**则安全暂停进入 `waiting_user`（`WORKSPACE_ROOT_REVOKED`）等待重选而不启动盲改；已在跑的 `staged` 回合完成或中止后只保留草稿（`retainDraft`），严禁回写已撤权目录。
7. **`PUT /api/v2/projects/:id/workspace-roots`**：
   - 允许为项目设置每个宿主机的默认目录（前端项目设置面板亦可查看各宿主机已记住的默认目录）。

### 4.2 Node Runner 协议升级、多账号执行身份探测与默认配置

> **现网多账号拓扑事实（`v2_members` 实查核验）**：共享云节点 `node_cloud_2a5df694-c` 上同时挂着两个 Agent——`Gemini2VPS` 以 runner 进程自身用户直接执行（`/usr/local/bin/agy acp ...`），而 `Gemini3VPS` 则是通过本机回环 SSH 切到独立 Linux 账号执行（`/usr/bin/ssh ... -i .../gemini3vps_internal gemini3vps@127.0.0.1`）。因此**节点进程 `fs.access` 通过，绝不等于 `Gemini3VPS` 真实 Unix 账号读写得动该目录**！

1. **WebSocket RPC 扩展（`src/node-runner/index.ts` & `src/server/node-hub.ts`）**：
   - `fs.list_dir`：支持查看 `.github` 等合法隐藏项目目录的父/自身（列表默认可保留隐藏系统点文件过滤或按需展示，但**路径校验绝不能误杀 `.` 开头的祖先目录**）；返回 canonical `root`、`workspaceRoot`、`workspaceRoots`、`entries`。
   - `fs.mkdir`（新增）：在指定白名单父目录下创建新子文件夹，沿用共享根目录的组写权限位并返回 canonical 路径。
   - `member.probe_workspace`（新增 · **真实执行身份验证**）：根据传入 `memberConfig` 区分执行身份完成无副作用目录可读/可进/可写探测——
     - 直接以 runner 用户启动的成员（如 `Gemini2VPS`）：校验 `fs.access(canonical, R_OK | W_OK | X_OK)`；
     - 通过 SSH / `runAs` 切换用户启动的成员（如 `Gemini3VPS` 经 `gemini3vps@127.0.0.1`）：通过该成员配置的受限传输通道（或同号探针 `test -d <dir> && test -r <dir> && test -x <dir> && test -w <dir>`）验证目标账号权限；若 `runner` 能列目录但目标账号缺权限（例如 `700 claude:claude`），在选目录绑定时直接返回 `403 WORKSPACE_MEMBER_ACCESS_DENIED` 与明确的属主/组权限修复提示，而不是等到发消息跑大模型时才报错。
   - `node.update_workspace_roots`（新增）：先校验 `!config.lockWorkspaceRoots` 与系统目录拒绝列表，再原子写入节点 JSON 配置文件并刷新内存配置，随后触发 `node.hello` 刷新控制面能力快照。
   - `workspace.stage_prepare` / `workspace.stage_publish` / `workspace.stage_cleanup`（原规划 `git.worktree_*` 扩展为完整并发隔离接口，与 §3.2 四步契约对齐）。
2. **云节点配对默认开箱即用（[node-runner/index.ts#L1195-L1202](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L1195-L1202)）**：
   - 新增 CLI 可选参数 `--workspace-root <path>`（支持多次传入）；
   - 若 `kind === 'cloud'` 且未显式关闭：自动创建默认持久根目录 `path.join(os.homedir(), 'duolawork-workspaces')`（若已传入 `--workspace-root` 则采用之），默认设 `allowWorkspaceBrowse: true`、`allowedWorkspaceRoots: [resolvedDefaultRoot]`，真正实现“配对完成即可直接在 UI 建项目/选目录”。

### 4.3 浏览白名单与执行白名单统一安全模块（`src/node-runner/workspace-policy.ts` + `src/server/workspace-policy.ts`）

- 统一修复 `contains` / `isWithinRoot` 误杀 Bug：
  ```ts
  export function isPathWithinRoot(canonicalRoot: string, canonicalTarget: string): boolean {
    const relative = path.relative(canonicalRoot, canonicalTarget);
    if (!relative) return true;
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }
  ```
  - 说明：通过先分别做 `fs.realpath` 解析物理路径，再用 `isPathWithinRoot` 判断归属，既能彻底阻断符号链接逃逸（如 `workspace/outside -> /etc`），又**不会误杀 `.github/workflows`、`.config`、`.duolawork` 等合法点目录**；同时同步修复本机端 [src/server/workspace-directories.ts#L6-L9](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workspace-directories.ts#L6-L9)。
- **全入口同源强校验（覆盖 `turn.session`、`turn.dispatch`、`turnMcpServers`）**：
  - 控制面在单回合内对同一个已解析 `ResolvedThreadWorkspace`（及 `staging.cwd`）一次性生成 `executionCwd`，并透传给原生会话初始化（`ensureNativeSession` → 节点 `turn.session`）、MCP Server 上下文（`turnMcpServers`）、以及实际回合派发（`turn.dispatch`）。
  - 在 [src/node-runner/index.ts#L255](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L255)、[#L602](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L602)、[#L646](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L646) 三处调用共同经过的 [`workingDirectory(cwd, scopeKey)`](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts#L965-L979) 内强制执行两条清晰分支：
    1. 若请求是空白隔离占位目录（`duolawork-v2-workspaces` / `duolawork-v2-steps` / `duolawork-v2-leads`）→ 映射为节点受管空白隔离目录 `~/.duolawork-node/scratch/<scope>`；
    2. 若请求是显式业务工作目录（含受管 worktree / stage 副本目录）→ **强制调用 `assertAllowedWorkspaceExecutionPath(allowedWorkspaceRoots, managedStageRoot, requestedCwd)`** 并确认物理路径命中允许根或当前有效 stage 副本且对目标路径有访问权限，否则**在 `turn.session` 与 `turn.dispatch` 环节一律立即拒绝，绝不启动底层 Agent**。

---

## §5 产品交互与全端 UI 设计（Desktop + Mobile）

### 5.1 顶栏单行标签 & 左翼 Mate 继承状态指示

```text
主会话 (绑定 VPS 目录):
[头像+绿点] xduola [T15] / [☁ Gemini2VPS ACP · DuolaWork ⌄]  [协作空间]

主会话 (本地 Mac 绑了 Xduola，刚刚切到 Gemini3VPS 但 VPS 未绑目录):
[头像+绿点] xduola [T15] / [⚠ 选择 Gemini2VPS ACP 目录 ⌄]        [协作空间]

Mate M18 (默认跟随主会话，未单独设置):
[头像+绿点] Mate（默认）[M18] / [☁ Gemini2VPS ACP · DuolaWork · 跟随主会话 ⌄]

Mate M18 (单独改绑了另一个目录或显式清除了绑定):
[头像+绿点] Mate（默认）[M18] / [☁ Gemini2VPS ACP · AdminPanel · 独立 ⌄]
[头像+绿点] Mate（默认）[M18] / [空白目录 · 独立 ⌄]
```

### 5.2 输入框上方对称跨宿主温和引导条（Mac ↔ VPS 完全对称，不拦发送）

当 `compatibility === 'host_unconfigured'`（无论从 Mac 切到 VPS，还是从 VPS 切回 Mac）或 `'root_unavailable'` 时，在 `.chat-composer` 内输入框正上方呈现一行克制、非阻塞的轻提示条（发送按钮保持可用，绝不弹红框报错）：
- 文案（`host_unconfigured`）：`当前在 {targetHostLabel} 默认空间运行（未关联项目目录；另在 {otherHost} 绑有 {oldFolder}）`
- 文案（`root_unavailable`）：`原目录在当前 {targetHostLabel} 已失效，已自动切至默认空间运行`
- 右侧 2 个按钮：
  1. `[选择 {目标宿主} 目录]`（直接打开对应宿主的统一目录选择器）
  2. `[不再提示]`（写入当前 `(threadId, targetHostKey)` 的 `mode='unbound'` 记录，永久固定走该宿主默认空间并收起提示条）

### 5.3 统一工作区选择器 `WorkspaceDirectoryDialog`（桌面弹窗 + 手机 `MobileSheet`）

所有工作区修改入口全部统一调起同一个组件，内部按当前上下文精准展示：

```text
┌─ 选择工作目录 · Gemini2VPS ACP ──────────────────────────── [×] ─┐
│ 当前位置：/srv/duolawork/workspaces/DuolaWork                     │
│ 项目根目录：[ /srv/duolawork/workspaces ⌄ ]  [← 上一级] [根目录]   │
│                                              [+ 新建文件夹]       │
│ ──────────────────────────────────────────────────────────────── │
│ ℹ 当前为 Mate 会话（当前状态：跟随主会话）                        │
│   保存后仅对「Mate（默认）」生效，不会改动主会话工作区            │
│   [恢复跟随主会话]   [清除绑定（改用独立空白目录）]                 │
│ ──────────────────────────────────────────────────────────────── │
│ 📁 backend                                                   >   │
│ 📁 frontend                                                  >   │
│ 📁 scripts                                                   >   │
│ ──────────────────────────────────────────────────────────────── │
│ [ ] 同时设为项目「Xduola」在这台电脑的默认目录 (仅主会话可见)      │
│ 本机还提供：[用 Mac 原生访达选择…]                                 │
│                                  [ 取消 ]    [ 使用此目录 ]       │
└──────────────────────────────────────────────────────────────────┘
```

- **本机宿主机增强**：弹窗照样可直接浏览，并额外提供 `[用 Mac 原生访达选择…]` 快捷按钮（复用 Electron `chooseDirectory`），选中后仍走统一的 `PUT /api/v2/threads/:id/workspace-directory` 保存！Web 浏览器或移动端访问本机 Agent 时同样顺畅使用。
- **新建文件夹**：点 `[+ 新建文件夹]` 行内输入名称按 Enter，立即调 `POST .../mkdir` 并进入新文件夹，适合在 VPS 上直接从零开新项目目录。
- **清除绑定 & 恢复跟随**：随时可在弹窗里把工作区清成空白隔离目录，或在 Mate 上点击 `[恢复跟随主会话]`。

### 5.4 协作空间「资源」页 & 节点设置页收口

1. **协作空间「资源」页（[CollaborationSpacePanel.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/CollaborationSpacePanel.tsx#L2302-L2390)）**：
   - 标题根据 `resolvedWorkspace` 动态显示 **`工作目录 · {targetHostLabel}`**（不再写死「本机工作目录」）；
   - 显示宿主来源标记（如 `VPS · 跟随主会话` / `本机 · 独立` / `未绑定（空白隔离目录）`）；
   - 「选择 / 更换目录」按钮**直接触发同一套 `WorkspaceDirectoryDialog`**（删掉此前调 Finder/裸 `PATCH` 的第二条腿）；
   - 若为远端目录，可正常展开浏览远端目录文件列表（复用 `nodeHub.listNodeDirectory`），并诚实提示「改动监控与终端仅在本机目录可用」。
2. **成员与节点设置页（[MembersUsagePage.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/MembersUsagePage.tsx)）**：
   - 在线节点卡片新增 **「开放工作区根目录」** 管理区（点击可添加/删除路径或开关浏览授权，走 `PATCH /api/v2/nodes/:id/workspace-roots`），从此不再需要管理员手改服务器 JSON。

---

## §6 分阶段开发方案（精确到文件与依赖顺序）

| 阶段 | 核心交付 | 涉及文件与精确改动 | 前置依赖 |
|---|---|---|---|
| **Phase 1**<br>全后端消费方同源收口 + 原生会话游标 + 旧端兼容验证 | `WorkspaceService` 成为全部服务端模块唯一绑定真相源，消除半迁移窗口 | • [src/shared/types.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/shared/types.ts)：新增 `WorkspaceHostKey`、`HostWorkspaceBinding`、`ResolvedThreadWorkspace` 等契约类型<br>• [src/server/db.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/db.ts)：建表 `v2_thread_workspace_bindings`、`v2_project_workspace_roots`、`v2_member_workspace_sessions`，实现**严苛同机归一化迁移**（`!DUOLAWORK_CLOUD_MODE && hostName === os.hostname() && fs.existsSync`）与游标种子迁移<br>• 新增 `src/server/workspace-service.ts`：实现 `resolveThreadWorkspace`、`setThreadWorkspace`（主会话与 Mate 对称写 `'unbound'`）、`inheritMainWorkspace`、`getProjectRootForHost` 及 `v2_threads` / `v2_projects` 只读兼容投影<br>• **一次性切齐全部后端消费方**：[src/server/threads.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/threads.ts)、[src/server/thread-queue.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/thread-queue.ts)、[src/server/tasks-fsm.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/tasks-fsm.ts)（`TaskSpec.workspaceHostKey`）、[src/server/workmates.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workmates.ts)、[src/server/delegations.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/delegations.ts)、[src/server/thread-tools.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/thread-tools.ts)、[src/server/development-tools.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/development-tools.ts)、[src/server/terminals.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/terminals.ts)、[src/server/pull-requests.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/pull-requests.ts)、[src/server/issues.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/issues.ts)、[src/server/debug-tools.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/debug-tools.ts)、[src/server/project-scripts.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/project-scripts.ts)<br>• [src/server/app.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/app.ts)：上线 `/workspace`、`/workspace-directory`、`PUT`、`/projects/:id/workspace-roots`，摘除 `/workspace-files` 与 `/git/*` 对独立 Mate 的 `mainThreadId` 强转，验证旧版客户端/节点投影兼容 | 无 |
| **Phase 2**<br>无竞态并发执行副本 + 统一白名单 + 真实账号探测 | 主/Mate 共享目录同文件并发零丢失（本机 + 远端同构）+ `node-runner` 安全与权限闭环 | • [src/server/workmate-workspace.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workmate-workspace.ts) & 新增 `src/node-runner/workspace-stage.ts`：实现 Active Directory Lease Gate（待在途 `direct` 落盘后再共享起跑）、含未提交脏改动的起始基线、`baseSha256` 原子比较发布、同文件冲突 `.conflict-<writer>-<shortId>` 保留与 `v2_workmate_conflicts` 入库、途中重启 `retainDraft`/清理恢复<br>• [src/server/workspace-policy.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workspace-policy.ts) & [src/server/workspace-directories.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/workspace-directories.ts) & 新增 `src/node-runner/workspace-policy.ts`：统一物理路径归属判定（修复 `.github` 等点目录误杀）<br>• [src/node-runner/index.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/node-runner/index.ts) & [src/server/node-hub.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/node-hub.ts)：`workingDirectory()`（覆盖 `turn.session`、`turn.dispatch`、`turnMcpServers`）强白名单拦截；新增 `member.probe_workspace` 按真实 Agent 身份验权（覆盖直跑 `Gemini2VPS` 与回环 SSH `Gemini3VPS`）；`pair --kind cloud` 默认初始化 `~/duolawork-workspaces` | Phase 1 |
| **Phase 3**<br>核心工作区 UI 收口 & **第一批核心验收关口** | 统一弹窗 + 双向对称引导 + 资源页收口，**先验证三大核心链路全通** | • [src/web/WorkspaceDirectoryDialog.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/WorkspaceDirectoryDialog.tsx)：宿主标题、清除绑定（主/Mate 写 `unbound`）、Mate 跟随/独立切换、`恢复跟随主会话`、本机 Finder 快捷入口、项目默认勾选<br>• [scripts/build-app.mjs](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/scripts/build-app.mjs)：调整 `WorkspaceDirectoryDialog-*` 按需 chunk 的 gzip 上限至 `10 KiB`（仍 `never in index.html`）<br>• [src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/App.tsx)、[src/web/NativeConversationControls.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/NativeConversationControls.tsx)、[src/web/CollaborationSpacePanel.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/CollaborationSpacePanel.tsx)：接入 `ResolvedThreadWorkspace`、非阻塞对称温和提示条与 `[不再提示]`（持久化 `unbound`）、默认空白空间兜底发消息、移除旧裸 `PATCH` 与双轨弹窗<br>• **第一批核心验收门禁（不通过不进 Phase 4）**：① 跨机来回切换（Mac ↔ VPS）记忆各自目录且原生会话不串；② Mate 改绑/解绑/恢复跟随绝不污染主会话，资源页同步浏览自身目录；③ 两路同时改**同一文件**（含事前已有未提交脏改动 + 途中重启场景）双方改动完整保留且冲突可视合并 | Phase 1 + 2 |
| **Phase 4**<br>自助扩展、现网零引用清理 & 统一 `4.2.0` 发布 | 在线建目录与管理员级根目录管理 + 现网安全清理 + 双端一次性发布 | • 目录 `mkdir` 前后端打通（`POST .../mkdir` + `fs.mkdir` 组权限继承 + 行内新建 UI）<br>• 管理员鉴权保护的 `PATCH /api/v2/nodes/:id/workspace-roots` + 节点硬黑名单/`lockWorkspaceRoots` + [src/web/MembersUsagePage.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/MembersUsagePage.tsx) 在线根目录管理 UI + 撤权时排队任务转 `waiting_user` 处理<br>• 现网整理：重绑 `T15 (xduola)` 到 `/srv/duolawork/workspaces/DuolaWork` 后，跑通全库**零引用校验**（含绑定/任务/steps/attempts/watches/conflicts）再清理 VPS `/var/tmp/duolawork-project.1cPBENP3` 快照目录<br>• 统一双端版本为 **`4.2.0`**（桌面 [package.json](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/package.json)、[mobile/package.json](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/mobile/package.json)、Android `versionCode 38`、iOS `4.2.0`），全量回归 + 双端真实构建/OTA/真机终验 | Phase 1–3 |

---

## §7 产品级验收标准（Acceptance Criteria，共 24 条硬性条款）

**所有条款必须 100% 通过后方可视为 v4.2.0 验收完成；严禁跳过或弱化任何一条断言。**

### A. 核心模型与 Mate 独立隔离（AC-01 ~ AC-06）
- **AC-01（Mate 默认跟随主会话同宿主绑定）**：主会话在本机绑 `A`，新建 Mate 未显式改绑前，`GET /workspace` 返回 `source='inherited_main'` 且 `effectivePath === A`；主会话改绑为 `B` 后，Mate 刷新立刻继承 `B`。
- **AC-02（修改 Mate 绝不反向污染主会话）**：在 Mate 弹窗中选择目录 `C` 并保存后，Mate 返回 `source='self'`, `effectivePath === C`；**主会话依然保持 `B`，且主会话的 `nativeSessionId` 不被重置、本机 Agent 照常发送成功**。
- **AC-03（修改主会话绝不覆盖已独立 Mate）**：继 AC-02 后把主会话改绑为 `D`，独立过目录的 Mate 依然保持 `C`，不被 `D` 覆盖；同家族另一位从未独立过的 Mate（如新建的 `Mate 2`）则自动跟随变为 `D`。
- **AC-04（Mate 显式清除绑定进入空白隔离态）**：在 Mate 弹窗点「清除绑定」后，Mate 写入 `mode='unbound'`，`source='explicit_unbound'`，`effectivePath === null`；即使主会话后续切换目录，该 Mate 依然停留在宿主隔离空白目录，不偷继承主会话。
- **AC-05（Mate 一键恢复跟随主会话）**：对处于 `self` 或 `explicit_unbound` 的 Mate 点击「恢复跟随主会话」，立刻回到 `source='inherited_main'` 并动态同步主会话当前目录。
- **AC-06（单会话按宿主机与工作区精确记忆绑定并隔离原生会话）**：在 `xduola` 中先用 `Codex` 绑定 Mac `/Users/duola/Desktop/Xduola`，再切到 `Gemini2VPS` 绑定 VPS `/srv/duolawork/workspaces/DuolaWork`，之后把同一对话在 VPS 临时改绑到 `Dir B` 再切回 `Dir A`，并在 `Codex ↔ Gemini2VPS ↔ Gemini3VPS` 间切换：各宿主与目录的 `nativeSessionId` 从 `v2_member_workspace_sessions` 各自精确续接，**零串目录、零覆盖原目录上下文**。

### B. 全入口统一与双向对称引导（AC-07 ~ AC-11）
- **AC-07（正向与反向跨宿主零报错兜底 + 温和引导与 `[不再提示]` 持久化）**：
  - `Mac 已绑 → 切到无绑定的 VPS Agent`：顶栏与输入框展示温和提示，**不点按钮直接发送消息也必须 `200/202` 成功运行在 VPS 默认独立空间并注入 1 行环境声明**（绝不因未选目录报错拦发）；点 `[不再提示]` 后持久化 `(threadId, nodeId, 'unbound', NULL)`，刷新/重启后引导条消失且始终正常发送；
  - **`VPS 已绑 → 切回本机 Mac Codex`（此前缺口）**：同样对称展示提示条，**不选目录直接发送也在本机默认独立空间成功执行不报 `409`**；点 `[不再提示]` 后持久化 `(mainId, 'local', 'unbound', NULL)` 永久收起提示条（绝不因 VPS 仍有绑定而再次跳出）。
- **AC-08（协作空间「资源」页与委派/Git 工具彻底收口，Mate 改绑后立即生效）**：在 `Gemini3VPS` 会话及**已独立改绑目录 `C` 的 Mate 会话**打开右侧「协作空间 → 资源」，标题显示各自真实宿主节点名而非主会话或「本机工作目录」；文件列表与 `/git/*`、委派目标均展示 Mate 自己的 `C` 目录而非被强转成 `mainThreadId`；点击选择目录弹出同一 `WorkspaceDirectoryDialog`（绝不弹出 Mac Finder）；移除裸 `PATCH` 后门。
- **AC-09（桌面与手机 390px 共用同一套选择器契约）**：在桌面 `1440×900` 与移动端 `390×844` 上分别打开 `WorkspaceDirectoryDialog`，均能看到当前宿主机名称、切换多根目录、浏览子目录、新建文件夹、清除绑定与 Mate 跟随/独立状态。
- **AC-10（项目按宿主绑定默认根目录）**：为项目 `Xduola` 设置 `local` 根目录为 Mac 路径、`node_cloud` 根目录为 VPS 路径；在项目下分别选 `Codex` 和 `Gemini3VPS` 点 `+ 新对话`，新会话分别自动带上对应宿主根目录；若只配了 Mac 没配 VPS，选 `Gemini3VPS` 新建时**绝不把 Mac 路径塞进新 VPS 对话**。
- **AC-11（历史存量自愈兜底与严苛宿主迁移合规）**：绑定在失效目录或 `/var/tmp/...` 越界目录的旧会话，`GET /workspace` 返回 `compatibility='root_unavailable'` 与友好重选引导，**直接发普通消息照常在默认独立空间成功发送不报错瘫痪**；当历史存在**第二台单独配对的 `kind='local'` 电脑**（其 `hostName !== 控制面 os.hostname()` 或路径不在控制面本机）时，迁移脚本**严禁把它合并为 `'local'`**，仍精确保留原 `nodeId`。

### C. 执行隔离与周边链路适配（AC-12 ~ AC-16）
- **AC-12（同目录并发同文件冲突保留、脏工作区起步与途中重启恢复）**：必须在**本机**与**远端 VPS 节点**同时验证以下 3 个强并发场景：
  1. **同时改同一个文件（非仅不同文件）**：同一项目目录（Git 及非 Git 均测）下，主会话与 Mate 同时修改同一个文件同一段落后，先完成方原子落盘原路径，后完成方自动保留完整修改到 `<name>.conflict-<writer>-<shortId><ext>` 并写入 `v2_workmate_conflicts`，双方**零字节丢失**，界面弹出合并冲突提示；
  2. **存在未提交脏改动起步 + 先 `direct` 后并发**：原目录已有未提交修改或跟踪/未跟踪文件时新开并发写作（及独占 `direct` 在途时切入第二写者），新回合起步 100% 继承既有未提交状态且等待前序 `direct` 落盘后再建副本，绝不从旧 `HEAD` 起步；
  3. **执行途中服务端 / Node 重启**：在多回合副本未发布完毕前重启进程，重启恢复识别 `workmate.stage:*` / node stage 记录，干净副本自动清理，有未发布产物的草稿进入 `retainDraft` 保全且不损坏 `root` 或重复产生冲突文件。
- **AC-13（纯单主会话独享走 Zero-Copy Fast-Path）**：仅单主会话独享目录且无 Mate 参与、无同目录并发时，本机与 VPS 均走 `direct` 零拷贝执行，不产生多余副本。
- **AC-14（任务系统、队列、WorkMate、委派与工具链全量传导 `hostKey`）**：在绑了 VPS 目录的会话及其独立 Mate 下派发代码任务、排队消息与 `delegate` 子任务，全部正确继承对应会话解析出的 `(effectiveHostKey, effectivePath)`；`thread_list` 对独立 Mate 返回其真实自身工作区而非 `main.workspacePath`；本机绝不把 `/srv/duolawork/...` 拿去调本机 `git worktree` 或 `stageWorkMateWorkspaceAsync`。
- **AC-15（WorkMate 监听与快照按实际会话宿主解析）**：Mate 与主会话绑不同目录时，主会话监听 Mate 完工只依据 Mate 自身工作区状态，且非 `'local'` 宿主永不误调本机 `fs`。
- **AC-16（共享协作空间仍互通）**：尽管主会话与 Mate 各自绑了不同工作区（甚至分别在 Mac 与 VPS），两者通过协作空间文档/文件/待办仍无缝实时共享。

### D. 安全边界与节点产品内自闭环（AC-17 ~ AC-20）
- **AC-17（全入口统一白名单 + 跨账号真实身份验权 + 根目录撤销防护）**：
  - 向 `node-runner` 传入越界路径（或 symlink 指向白名单外）分别尝试触发 `turn.session` 初始化、`turnMcpServers` 与 `turn.dispatch` 执行，三个入口全部在底层 Agent 启动前拦截拒绝；
  - **共享节点多账号事前标灰 + 绑定兜底拦截**：在同节点下建立仅 runner 账号可读而 `gemini3vps` 账号无权的目录，在 UI 切换 `Gemini3VPS` 打开选目录弹窗时，`GET /workspace-directory` 直接返回该项 `accessible: false` 并在列表提前标灰禁用（避免用户点完才报错）；若绕过前端直接调 `PUT` 强行绑定，服务端通过 `member.probe_workspace` 拒绝返回 `403 WORKSPACE_MEMBER_ACCESS_DENIED`（而 `Gemini2VPS` 可正常选定）；
  - **授权管控与撤销处置**：使用 Agent 会话 token 调 `PATCH /api/v2/nodes/:id/workspace-roots` 或传入 `/etc` / `/` / `~/.ssh` 一律返回 `403/400`；撤除某个已绑根目录后，等待中的自动化代码任务步骤自动暂停进 `waiting_user` (`WORKSPACE_ROOT_REVOKED`)，交互聊天则自动切入默认独立空间照常可用不崩溃。
- **AC-18（修复 `.` 开头合法目录误杀）**：节点和本机打开含有 `.github/workflows` 或 `.config` 子目录的项目路径（直接 `path` 进入），不再触发「不在范围内」错误，同时 `..` 路径穿越与 symlink 逃逸继续 100% 拦截。
- **AC-19（节点在线新建文件夹 & 产品内管理开放根目录）**：在目录选择器点「新建文件夹」成功在 VPS 创建目录（保留协作组权限）并立即选中绑定；管理员登录态在「成员与设置 → 执行节点」卡片在线添加/删除第二个根目录（`lockWorkspaceRoots=false` 时），不手工重启节点进程、不手改 JSON，立刻在弹窗生效。
- **AC-20（云节点开箱默认开启浏览）**：新跑一次 `node-runner pair --kind cloud`（带或不带 `--workspace-root`），配对后即默认 `allowWorkspaceBrowse: true` 与有效持久目录，直接在 UI 可选目录。

### E. 全量测试、真实线上双端验收与版本清理（AC-21 ~ AC-24）
- **AC-21（自动化测试全绿）**：新增专门测试集 `tests/multi-host-workspace.test.ts` 覆盖 AC-01 ~ AC-20；根目录全量 `npm test` 与 `cd mobile && npm test` **全部 0 失败、0 跳过**；`npm run typecheck && npm run build` 满足按需加载 chunk 与核心体积限制。
- **AC-22（线上真实双端 & 真机验收）**：部署更新云端/本地桌面工作台与 VPS 节点到统一提交；用真实 Chrome（1280+ 桌面与 390px 手机）在**原会话 + 新建独立 Mate** 中实际验证：① Mac `Codex` ↔ `Gemini2VPS` ↔ `Gemini3VPS` 来回切换不互覆盖；② `Mate` 改绑目录后主会话稳如磐石；③ 两套 VPS Gemini 均在 UI 创建/选中持久目录并成功完成原生文件工具调用与回复交付；④ 在 Android 模拟器/真机安装 `4.2.0` APK 或 OTA 升级并验证登录态保留与目录选择器完整可用。
- **AC-23（零引用校验后的现网历史清理）**：重绑本机 `T15 (xduola)` 至 `/srv/duolawork/workspaces/DuolaWork` 并对全库（`v2_threads`、`v2_thread_workspace_bindings`、`v2_tasks`、`v2_task_steps`、`v2_dispatch_attempts`、`v2_workmate_watches`、`v2_workmate_conflicts`）校验对 `/var/tmp/duolawork-project.1cPBENP3` **引用计数为 0** 后，再执行清理；不再依赖 `evidence/` 中的临时补丁脚本上线运行。
- **AC-24（统一版本卫生）**：桌面端 [package.json](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/package.json)、[src/server/index.ts](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/server/index.ts)、[src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/src/web/App.tsx)、移动端 [mobile/package.json](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/mobile/package.json)、[mobile/android/app/build.gradle](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/mobile/android/app/build.gradle)（`versionCode: 38`）、[mobile/ios/App/App.xcodeproj/project.pbxproj](file:///Users/duola/Desktop/Xduola/32号-Agent-Hub/mobile/ios/App/App.xcodeproj/project.pbxproj) 全部统一对齐为 **`4.2.0`**，只打包与发布**一次**。

---

## 附录 · 实施防退化铁律（Anti-Drift Checklist）

后续执行工程师/Agent 在实施 Phase 1–4 时，每次提交前自检以下 7 项，触犯任意一条即视为继续打补丁、必须打回重改：
1. 是否仍有代码在写入工作区时只写 `workspacePath` 不写 `workspaceNodeId`（或反过来）？
2. 是否仍有前端或接口只对 `remote-node` 生效、对 `local` Agent 漏掉对称逻辑？或对未绑目录/失效目录的普通聊天继续抛 `409` 阻断用户发送？
3. 是否仍有 Mate 写操作（选目录、清目录）去更新 `mainThreadId` 的绑定？或迁移脚本按 `kind = 'local'` 盲目把其他独立电脑合并成本机 `'local'`？
4. 是否仍有协作空间 `/workspace-files`、`/git/*`、`delegations`、`development-tools`、`thread-tools`、Task FSM、WorkMate 绕开 `WorkspaceService` 直接读 `thread.workspacePath` 或强行跳转到 `mainThreadId`？
5. 是否仍在多会话共享同一目录时让先到者裸写原目录、导致后到者丢失未提交改动或缺乏同文件 `.conflict-*` 冲突保留？
6. 是否仍在 `node-runner` 里绕过 `workingDirectory()` 白名单校验（包括 `turn.session`）、未验证实际 `member` 执行账号权限（如回环 SSH 的 `Gemini3VPS`）、或用 `part.startsWith('.')` 误杀 `.github` 等目录？
7. 是否仍存在未做全库零引用校验就清理 `/var/tmp`、或开放根目录修改未加管理员鉴权/系统目录黑名单？

# DuolaWork v4.0 研发全场景迁入与侧边栏重构 —— 工程交接执行手册（M1–M5）

> **文档状态**：已拍板定稿（Single Source of Truth，可直接照此施工）
>
> **目标仓库**：`/Users/duola/Desktop/Xduola/32号-Agent-Hub`（分支 `main`，基线 Commit `7294329`，版本 `3.0.0`）
>
> **继承关系**：本文档承接历史基线 [`docs/duolawork-roadmap-spec-v3.1.md`](./duolawork-roadmap-spec-v3.1.md)，正式**解除 v3.1 第 `0.2` 节对「PR/CI 托管」「移动端模拟器」「AI 主动委托子代理」的封印**，并新增用户拍板的**左侧边栏极简化重构（全量会话优先 + 底部统一设置中心）**。目标是让用户在**日常办公/协作 + 全量研发场景**下从 T3 Code 完整迁入 DuolaWork，且**核心能力零降级**。

---

## 0. 交接总览、已拍板产品决策与绝对红线

### 0.1 已核实的本机运行环境基线
接手 Agent 开始修改前，请知悉以下已在目标机实测核准的工具链与基线（不要重复猜测环境）：
- **Node & Electron**：本机 Node `v24.19.0`（ABI `137`），桌面端 `electron` `^45.5.0`（实测 `45.5.0`，内置 Node `v24.22.3`）；构建与测试脚本位于 [`package.json`](../package.json)。
- **前端与移动壳**：React `19.1.0` + Vite `6.3.5` + TailwindCSS `4.1.7`；移动端 Capacitor v7 位于 [`mobile/`](../mobile/package.json)（v3.2.1）。
- **已验证本机 CLI 工具链**：
  - `claude`: `2.1.296 (Claude Code)`（支持 `--input-format stream-json`、`--output-format stream-json`、`--replay-user-messages`、`--permission-prompts host`、`--permission-mode acceptEdits|plan|manual|bypassPermissions`、`--fork-session`、`--forward-subagent-text`、`--tools`、`-w/--worktree`）
  - `codex`: `codex-cli 0.172.0`
  - `agy`: `/Users/duola/.local/bin/agy`（支持 `acp`、`--mode accept-edits|auto|plan`、`--sandbox`）
  - `gh`: `/opt/homebrew/bin/gh`（`2.95.0`）
  - 移动端设备 CLI：`/usr/bin/xcrun`、`/opt/homebrew/bin/adb`

### 0.2 已最终敲定的产品决策（无需再次询问用户）
1. **左侧边栏上半部分 100% 改为全量会话列表**：彻底移除现行 [`src/web/App.tsx`](../src/web/App.tsx#L3225-L3285) 上方占位的全部 5 个 `.nav-home` 配置入口（`成员与用量`、`连接器`、`Vault 凭证库`、`定时任务`、`连接手机`）。
2. **「定时任务」在侧边栏不留任何入口或小图标**：已核实用户每个会话右侧协作空间的「任务」Tab（[`src/web/CollaborationSpacePanel.tsx`](../src/web/CollaborationSpacePanel.tsx#L2229-L2263)）已直接管理当前会话的所有定时任务与单次任务；跨会话全局总览 [`SchedulesPage.tsx`](../src/web/SchedulesPage.tsx) 统一收进底部「设置 → 定时任务」。
3. **底部唯一「设置」入口**：侧边栏底部收拢为唯一一个「设置」入口（聚合红点提示 + `Cmd+,` 快捷键），打开统一的 `SettingsPage`，零重写复用现有 5 大配置页并整合通知设置与设备会话管理；桌面端与手机原生壳（`__DW_NATIVE_SHELL__`）保持同一导航心智。
4. **全面对标 T3，不做功能降级**：M1–M5 必须完整按本手册落地；仅第 7 章登记的 `K1–K6` 客观物理/上游边界按规定缓解策略处理，不得以“做起来麻烦”为由私自删减 M1–M5 功能。

### 0.3 绝对红线（违背任何一条直接判为验收不通过）
1. **既有日常资产零破坏**：`Xhunter` 定时日报任务、协作空间「资料 / 任务 / 资源」版本化存储、DuolaBase 连接器与 Vault 凭证库、手机端远程遥控必须零中断迁移；所有 SQLite 表/列变更必须幂等（`CREATE TABLE IF NOT EXISTS` 或带安全默认值的安全 `ALTER TABLE`）。
2. **受保护实例与生产环境红线**：
   - `isExcludedClaudeVps`（[`src/shared/types.ts`](../src/shared/types.ts#L16-L33)）、`/opt/duolawork/current`、已有 `systemd` 服务与 `~/.config/agent-hub` 现有凭证文件严禁受任何破坏性影响；
   - 任何测试与升级脚本严禁对用户正在运行的生产 `DuolaWork.app` 发送 `SIGKILL`（遵循 `activate-helpers.mjs` 优雅退出保护）。
3. **Fail-Closed 安全与隐私红线**：
   - 任何 `approval_required` / `auto_accept_edits` 等待确认卡片在超时、断线或服务异常退出时一律按拒绝/取消处理，严禁自动放行；
   - 任何私密输入值（密码、API Key、OTP、Cookie、GitHub Token 明文）绝不落盘进 SQLite、对话正文、SSE 历史或日志文件；
   - 内置预览浏览器永久使用独立隔离分区（`persist:duolawork-preview*`），绝不读取系统日常 Chrome Profile；
   - **严禁自动识别、点击、等待或绕过 CAPTCHA / Turnstile / Cloudflare / Proof-of-Work 人机验证**，遇到拦截必须停下交由人工在预览窗内亲自完成。
4. **确定性控制面 0 Token 浪费**：列表、排队、分叉、Worktree 创建、Git/PR/CI 状态检查与 Watch、终端、预览操作、模拟器控制、FTS5 检索均由确定性程序执行，严禁为此额外唤醒 LLM 回合。
5. **前端规范（`DW2-11`）硬约束**：全前端（`src/web/`）必须保持 **0 `<select>`、0 `<details>`、0 `<datalist>`**，**0 工程黑话**（`['仅唤醒 1 人', '线性单主线', '静置空耗', '防堵死', '不含主对话闲聊']`），首屏入口 JS gzip **严格 `< 160 KiB`**；桌面窄栏（`280px`）、标准桌面（`1360px`）与手机竖屏（`390x844`）浅/深色主题全通过。

### 0.4 施工纪律
- 严格按 **`M1 → M2 → M3 → M4 → M5`** 顺序推进；
- 每完成一个 Milestone，必须跑通该阶段全部自动化测试 + 真实联调门禁后单独提交一次 clean commit，再进入下一阶段；
- 遇到未预见环境阻塞时，立即停下上报精确根因、已尝试动作与可选方案，不要凑合降级交差。

---

## 1. 必读工程陷阱预警（接手前先排雷）

我们已完成全仓关键链路源码审查，以下 **5 个真实陷阱**如果不提前设计避坑，会在 M1–M4 直接踩爆测试与打包：

### 陷阱 1：`DW2-11` 总包 240 KiB 预算墙只剩 0.94 KiB
- **代码实证**：[`tests/core-fsm-and-sandbox.test.ts`](../tests/core-fsm-and-sandbox.test.ts#L755-L811) 当前硬校验 `entryGzipBytes < 160 * 1024` **且** `totalGzipBytes < 240 * 1024`（扫描 `dist/web/assets/*.js` 全部 `.js` chunk 之和）。而在基线 `7294329` 上，`npm run build` 输出的 `jsGzipKB` 已达 **`239.06 KB`**！
- **处置要求**：
  - 首屏入口 **`entryGzipBytes < 160 KiB` 永久不可放宽**（当前远未超标，必须守住首页首屏速度）；
  - **在 M1 修改 `DW2-11` 断言口径**：将全量懒加载分包之和预算由 `240 KiB` 调整为「核心业务分包之和 `< 280 KiB`」，并对明确豁免的重型开发按需库（如 M4 的 `xterm-*.js`）在 `dist/web/index.html` 中**强制校验不存在 `<script>` 或 `<link rel="modulepreload">` 预加载标签**，确保首屏加载零增长。

### 陷阱 2：`scripts/package-mac.mjs` 不拷贝 `node_modules/` 且内置 Electron ABI 与系统 Node 可能不同
- **代码实证**：[`scripts/package-mac.mjs`](../scripts/package-mac.mjs#L207-L232) 仅把 `dist/` 与 `desktop/` 复制进 `DuolaWork.app/Contents/Resources/app/`，**完全不打包根 `node_modules/`**；同时 Electron `45.5.0` 内置 Node `v24.22.3`，与本机 `/nvm` 的 `v24.19.0` 运行环境隔离。
- **处置要求**：
  - **M2 启动独立 Server Daemon**：打包后的 `.app` 内**禁止**假定系统 PATH 一定存在 `/nvm/node`，必须通过设置环境变量 `ELECTRON_RUN_AS_NODE=1` 复用 `DuolaWork.app` 自身的 `process.execPath`（或受控二进制）拉起 `dist/server/index.mjs`，确保零外部 Node 依赖且 `node:sqlite` 等内置模块 100% 一致；
  - **M4 引入 `node-pty`**：在 [`scripts/build-app.mjs`](../scripts/build-app.mjs) 的 `esbuild` 配置将 `'node-pty'` 标为 `external`；针对目标 Electron `45.5.0`（或随 `ELECTRON_RUN_AS_NODE=1` 对应 ABI）完成 `node-pty` 原生 `.node` 产物构建后，必须在 [`scripts/package-mac.mjs`](../scripts/package-mac.mjs) **执行 `codesignAppBundle` 之前**把最小必需的 `node-pty`（含 `0755` 权限的 `spawn-helper`）拷贝进 `Contents/Resources/app/node_modules/node-pty`，由 `walkBundleSignTargets`（第 127 行已支持 `.node`）一并深度签名并在冷启动冒烟测试里验证 PTY 可实际创建与输出。

### 陷阱 3：`package-mac.mjs` 隔离冷启动冒烟与孤儿 Daemon 清理
- **代码实证**：[`scripts/package-mac.mjs`](../scripts/package-mac.mjs#L275-L380) 使用 `DUOLAWORK_V2_TEST_MODE=1`、随机空闲端口 `port1`/`port2` 和临时 `testDbPath` 跑两遍冷启动 + 持久化重连测试，并在结束后给 Electron 子进程发 `SIGTERM`。
- **处置要求**：M2 必须保证在 `DUOLAWORK_V2_TEST_MODE=1` 下桌面进程退出时同步优雅关闭其拉起的测试 Server Daemon（例如 `DUOLAWORK_STOP_DAEMON_ON_QUIT=1`），并在独立临时目录写 lock 文件，绝不可污染用户日常 `~/.config/agent-hub/server-runtime.json` 或留下孤儿进程导致冒烟测试挂死。

### 陷阱 4：`CodexAppServerDriver` 动态工具仅在 `thread/start` 注册
- **代码实证**：[`src/server/drivers/codex-driver.ts`](../src/server/drivers/codex-driver.ts#L288-L313) 注记 `// Codex only registers dynamicTools on thread/start. Resume retains the original schema.`，并通过 `codexToolset` 签名判断是否能 `thread/resume`。
- **处置要求**：随着 M3（PR/Issue/Worktree 工具）、M4（完整 Preview/Device/HTML 工具）、M5（Delegation/Thread 工具）接入 `ScopedTurnMcp`，若某对话中途因工具集变化导致签名变动，必须沿用已有的工具集切换重开会话机制并借助 [`handoff.ts`](../src/server/handoff.ts) 无损交接上下文，同时在 UI 给出清晰提示而非静默丢新工具。

### 陷阱 5：既有 Playwright / Mobile 自动化测试直接锚定旧侧栏选择器
- **代码实证**：[`tests/mobile-pairing-qr.test.ts`](../tests/mobile-pairing-qr.test.ts#L189) 直接点击 `getByTestId('sidebar-connect-phone-btn')`，[`mobile/tests/workbench-ui.test.ts`](../mobile/tests/workbench-ui.test.ts#L224) 直接断言该 testid 为 `0`。
- **处置要求**：M1 移除 `.nav-home` 后必须同步更新这两处测试，改为验证新入口 `data-testid="sidebar-settings-btn"` → `data-testid="settings-tab-mobile"`，不得删减测试覆盖场景。

---

## 2. M1 施工单：左侧边栏极简重构 + 统一设置中心 + Project 分组模型

### 2.1 目标与边界
- 彻底把侧边栏上半部分还给「对话与项目」，消除 5 个 `.nav-home` 配置入口对黄金首屏空间的占用；
- 用统一的 `SettingsPage` 整合常规设置、归档管理、成员与节点、连接器、Vault、全局定时任务总览、手机配对与通知设置；
- 引入一等公民 `v2_projects` 表，使同一代码仓库的会话（本地与后续 Worktree）按项目自然归组，无工作目录的日常办公对话归入「通用 / 日常协作」。

### 2.2 数据模型与迁移契约（`src/server/db.ts`）
```sql
CREATE TABLE IF NOT EXISTS v2_projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace_root TEXT UNIQUE,
  default_env_mode TEXT NOT NULL DEFAULT 'local', -- 'local' | 'worktree'
  auto_pull INTEGER NOT NULL DEFAULT 0,
  start_from_origin INTEGER NOT NULL DEFAULT 1,
  default_member_id TEXT REFERENCES v2_members(id),
  default_model_json TEXT,
  scripts_json TEXT NOT NULL DEFAULT '[]',
  icon_json TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_pinned_updated ON v2_projects(archived, pinned DESC, updated_at DESC);
```
**幂等升级迁移逻辑（启动 `migrate()` 执行）**：
1. 插入/确保保留内置通用项目 `id = 'default'`（`workspace_root = NULL`，标题 `'通用对话'` / `'General'`）；
2. 扫描 `v2_threads` 中所有 `workspace_path IS NOT NULL AND TRIM(workspace_path) != ''` 且尚未对应到非 `'default'` 项目记录的目录，按 `path.resolve(workspacePath)` 去重自动创建 `v2_projects` 行（`title` 默认取目录 basename），并将对应 `v2_threads.project_id` 批量回填；
3. 严禁修改既有对话标题、消息顺序、定时任务绑定与协作空间关联。

### 2.3 后端接口与共享类型契约
- `src/shared/types.ts`：新增 `ProjectScriptConfig`、`ProjectRecord`、`ProjectIconConfig`；更新前端导航类型：
  `export type SettingsTab = 'general' | 'members' | 'connectors' | 'vault' | 'schedules' | 'mobile';`
- `src/server/projects.ts`（新建）与 `src/server/app.ts`：
  - `GET /api/v2/projects`（包含按 `archived` 过滤）
  - `POST /api/v2/projects`（注册本地目录为项目或更新项目名；路径校验规范化，禁止非法路径）
  - `PATCH /api/v2/projects/:id`（更新 `title`、`defaultEnvMode`、`autoPull`、`startFromOrigin`、`defaultMemberId`、`scripts`、`pinned`、`archived`）
  - `DELETE /api/v2/projects/:id`（仅删除项目归组记录本身，绝不删除磁盘目录；属下线程保留或归入 `default`）
  - `GET /api/v2/bootstrap` 新增返回 `projects: ProjectRecord[]`（向后兼容老字段）。

### 2.4 前端 UI、交互与 `data-testid` 契约
1. **重构左侧边栏（`src/web/App.tsx` + `src/web/styles/conversation.css` + `src/web/styles.css` + `mobile/src/shell.css`）**：
   - **顶部固定区**：品牌标识 + 搜索输入 + 一键「+ 新建对话」按钮（紧凑排布）；
   - **主体 100% 滚动区（`.channel-list`）**：
     - **置顶区**：所有 `pinnedAt != null` 的主会话置顶展示；
     - **按项目可折叠分组**：每个活跃项目一行分组头（显示文件夹/项目图标、项目标题、展开/折叠箭头、右侧快捷 `+` 在该项目下新建会话）；「通用 / 日常协作」分组展示 `workspacePath === null` 且属主会话的对话；
     - **WorkMate 子列表与状态微标**：继续保留每个主会话下方的可折叠 Mate 子树与实时运行中/排队/待审批圆点；
   - **底部唯一配置区（`.sidebar-footer`）**：
     - 移除 `archives` 折叠列表和冗余文本占据的空间；
     - 保留手机原生端 `props.mobileSidebarFooter`（工作台切换卡 + 更新检查）；
     - 固定一行唯一「设置」入口 button（`data-testid="sidebar-settings-btn"`）：包含齿轮图标 + `设置 / Settings` + 异常汇总状态圆点（当存在节点离线、任意成员配额 `<= 20%`、DuolaBase 连接器异常或发现移动端/桌面更新时亮起警示色）+ 右侧极简主题切换（Sun/Moon）图标与版本号，支持快捷键 `Cmd+,` / `Ctrl+,` 切换打开与关闭。
2. **统一设置中心（`src/web/SettingsPage.tsx`，懒加载 `React.lazy` 分包）**：
   - 桌面端左窄分类菜单 + 右内容滚动画布；手机端（`max-width: 768px` 或 `__DW_NATIVE_SHELL__`）自动改为顶部横向可滑动胶囊 Tabs + 返回按钮；
   - 6 个固定 `data-testid="settings-tab-<id>"`：
     - `settings-tab-general`：外观主题、中/英语言切换、新建对话默认权限（从原 `MembersUsagePage.tsx:1260` 迁入）、历史归档对话列表与只读打开入口（原侧栏底部 `archives` 迁入此处）、版本信息与检查更新；
     - `settings-tab-members`：直接挂载 [`MembersUsagePage.tsx`](../src/web/MembersUsagePage.tsx)；
     - `settings-tab-connectors`：直接挂载 [`ConnectorsPage.tsx`](../src/web/ConnectorsPage.tsx)；
     - `settings-tab-vault`：直接挂载 [`VaultPage.tsx`](../src/web/VaultPage.tsx)；
     - `settings-tab-schedules`：直接挂载 [`SchedulesPage.tsx`](../src/web/SchedulesPage.tsx)；
     - `settings-tab-mobile`：非原生手机壳下内嵌展示配对二维码/手动配对地址生成（复用 `ConnectPhoneModal` 核心逻辑，去掉模态外框即可），并直接挂载 [`SettingsNotifications.tsx`](../src/web/SettingsNotifications.tsx) 与活跃设备会话列表/吊销按钮（从原 `MembersUsagePage.tsx:1215-1258` 迁入）。
3. **全面向后兼容跳转**：
   - `MainViewMode` 更新为 `'thread' | 'task' | 'archive' | 'settings'`；
   - [`CollaborationSpacePanel.tsx`](../src/web/CollaborationSpacePanel.tsx#L97) 的 `onNavigatePage(page)`、URL `?view=members|connectors|vault|schedules`、以及手机端顶部横幅跳转全部无缝转换为 `setViewMode('settings'); setSettingsTab(mappedTab)`；
   - 移除不再需要的独立 `ConnectPhoneModal` 冗余弹窗调用（或在设置内复用该视图逻辑），保持组件无死代码。

### 2.5 改动文件清单（M1）
- 新增：`src/server/projects.ts`、`src/web/SettingsPage.tsx`、`tests/projects-and-sidebar.test.ts`
- 修改：`src/shared/types.ts`、`src/server/db.ts`、`src/server/app.ts`、`src/web/App.tsx`、`src/web/MembersUsagePage.tsx`、`src/web/CollaborationSpacePanel.tsx`、`src/web/lib/i18n.ts`、`src/web/styles.css`、`src/web/styles/conversation.css`、`mobile/src/shell.css`、`tests/core-fsm-and-sandbox.test.ts`、`tests/mobile-pairing-qr.test.ts`、`mobile/tests/workbench-ui.test.ts`

### 2.6 可执行验收命令与门禁清单（M1）
```bash
npm run typecheck
npm run build
npm test
cd mobile && npm run typecheck && npm run build && npm test && cd ..
```
- [ ] **视觉与布局核验（必须 Playwright 真实截图自查）**：在 `280px`（桌面最窄侧栏）、`1360x900`（标准桌面）与 `390x844`（手机竖屏）的浅色与深色模式下，左侧边栏顶部无任何 `.nav-home` 按钮；主体 100% 展示置顶与项目分组会话列表；底部 `sidebar-settings-btn` 单行清晰不溢出、不截断、不重叠。
- [ ] **定时任务与旧跳转零回归**：确认会话右侧协作空间「任务」Tab 正常操作单个定时任务；旧 URL `?view=schedules`、`?view=members` 与协作空间内「管理连接器 / Vault / 查看完整成员」按钮均可直达对应设置 Tab。
- [ ] **红点与设置闭环**：通过 Playwright 验证 `settings-tab-mobile` 内的二维码生成与通知表单保存；验证手机壳下 `sidebar-settings-btn` 存在但无本机二维码暴露。
- [ ] **性能门槛**：`npm run build` 验证 `entryGzipBytes < 160 KiB` 且核心 `totalGzipBytes < 280 KiB`；`DW2-11` 检查 0 `<select>` / `<details>` / `<datalist>` / 0 禁用黑话。

---

## 3. M2 施工单：Server Daemon 进程解耦 + `8790` 开发沙盒 + 透明 MCP

### 3.1 目标与边界
- 将 HTTP 服务、SQLite、Agent 调度、定时任务与中继连接彻底从 Electron 主进程剥离为独立 `duolawork-server` Daemon；
- 实现「关闭/重启桌面壳绝不中断后台运行中对话与手机控制」；
- 建立 `DUOLAWORK_PROFILE=dev` 沙盒规范（`8790`），彻底安全支撑「用 DuolaWork 开发 DuolaWork 自己」；
- 消除 [`src/server/drivers/acp-driver.ts`](../src/server/drivers/acp-driver.ts#L67-L100) 隐式丢 MCP 工具继续跑的静默降级。

### 3.2 进程通信与运行时文件契约
1. **运行时状态文件**（`~/.config/agent-hub/server-runtime.json`，权限 `0600`，`dev` 沙盒落 `~/.config/agent-hub/server-runtime-dev.json`）：
   ```json
   {
     "pid": 12345,
     "port": 8780,
     "host": "127.0.0.1",
     "profile": "prod",
     "buildId": "20261206...",
     "protocolVersion": "dw2-proto-...",
     "bridgeToken": "<32-byte-random-base64url>",
     "startedAt": "2026-12-06T07:00:00.000Z"
   }
   ```
2. **Daemon 管理端点（`src/server/app.ts`）**：
   - `GET /api/v2/admin/status`：返回 `{ pid, uptimeMs, buildId, draining, activeTurnCount, activeTerminalCount, desktopConnected }`；
   - `POST /api/v2/admin/drain`（仅本机 loopback 或合法 `bridgeToken`）：置 `draining = true` 停止新触发定时任务，并返回当前 `activeTurnCount`，直到活跃回合全部结算。
3. **Desktop Host Bridge（`src/server/desktop-host.ts`，新建）**：
   - WebSocket 路由 `/api/v2/internal/desktop-host`，仅接受 loopback 请求并强制校验 `Authorization: Bearer <bridgeToken>`（使用 `timingSafeEqual`）；
   - 双向 RPC 协议支持方法：
     - `desktop.chooseDirectory(defaultPath)` → 调用 Electron `dialog.showOpenDialog`
     - `desktop.setTheme(theme)` → 调用 Electron `applyWindowTheme`
     - `desktop.openPopout(opts)` → 打开独立 Reader 窗
     - `desktop.syncPowerSaveBlocker(policy)` → 控制 Electron `powerSaveBlocker`
     - `preview.command(threadId, action, args)` / `preview.agent(threadId, operation, args)` → 操控 Electron `WebContentsView`
   - 当 Electron 未启动或正在重启时，Desktop Host 标记离线；此时若调用纯桌面端工具（如 `preview_*`）返回清晰可重试错误（`桌面端窗口未打开或正在重启，请打开 DuolaWork 窗口后重试`），**绝不崩溃 Daemon**。

### 3.3 Electron 启动、退出与 `8790` 沙盒改造
1. **改造 [`desktop/main.cjs`](../desktop/main.cjs)**：
   - 启动时先探活对应 profile 端口 `/api/v2/health`：
     - 若已存在活跃 Daemon 且版本兼容 → 直接连接 WS Bridge 并打开窗口，**不再二次启动 `DuolaWorkApp`**；
     - 若不存在 → 使用 `env: { ...cleanEnv, ELECTRON_RUN_AS_NODE: '1', DUOLAWORK_DAEMON: '1', ... }` 通过 `spawn(process.execPath, [serverIndexPath], { detached: true, stdio: ... })` 拉起后台 Daemon，轮询健康探针就绪后再连 Bridge 开窗。
   - **退出保护（核心）**：普通关窗或 `Cmd+Q` 退出桌面壳时，若处于 `DUOLAWORK_V2_TEST_MODE=1`（或用户勾选「退出应用时同时停止后台服务」且无活跃回合），才通知 Daemon 关闭；**默认生产模式下关闭或重启桌面 App 壳不杀后台 Daemon**，且 `will-prevent-unload` 同步草稿确认框在弹窗期间不会阻塞 `8780` 端口任何 HTTP/SSE 请求！
   - 当 `DUOLAWORK_V2_TEST_MODE=1`（如 `package-mac.mjs` 冒烟）：强制独立临时 `runtimeFile`、`DUOLAWORK_V2_PORT`、及 `DUOLAWORK_STOP_DAEMON_ON_QUIT=1`，保证退出测试后清理干净零残留。
2. **沙盒 Profile `DUOLAWORK_PROFILE=dev`**：
   - 集中定义在 `src/server/runtime-profile.ts`（新建）：默认映射端口 `8790`、SQLite `duolawork-dev.sqlite`、文件目录 `files-dev`、`userData` 后缀 `-dev`、`enableRemoteAccess = false`（防止测试机抢占真实手机 Relay 通道）；[`package.json`](../package.json) 新增 `"dev:sandbox": "DUOLAWORK_PROFILE=dev node --import tsx src/server/index.ts"` 与 `"desktop:sandbox": "DUOLAWORK_PROFILE=dev node scripts/run-desktop.mjs"`。
3. **优雅升级脚本 [`scripts/activate-local.mjs`](../scripts/activate-local.mjs)**：
   - 升级时读取 `/api/v2/admin/status` 与 `/api/v2/health`：
     - 若 `activeTurnCount > 0`，先调用 `/api/v2/admin/drain` 并在终端打印实时等待中的活跃会话进度（禁止发 `SIGKILL`）；
     - 若 Server 代码未改动（比较 `serverSha256`）仅重打包了前端/桌面壳，支持提示并优先热重启桌面壳不中断后台长连接；若 Server 发生变更，待 drain 归零后原子替换 `.app` 并重启 Daemon + Desktop。

### 3.4 消除 `AcpStdioDriver` 隐式 MCP 降级
- 改造 [`src/server/drivers/acp-driver.ts`](../src/server/drivers/acp-driver.ts#L67-L100)：
  - 当执行端（`agy` / `gemini`）拒绝部分或全部 `mcpServers` 时，**禁止默认悄悄清空 MCP 继续往下执行完整轮**；
  - 默认策略改为 **通过 `TurnApprovals` 弹出结构化确认卡**（明确列出被拒 MCP 名称、错误详情，提供 2 个按钮：「修好连接后中止本轮去排查（默认 deny/cancel）」 vs 「已知晓工具缺失，仅本次降级继续执行」）；只有用户明确点击后者才以受限 MCP 继续本轮，彻底杜绝隐形工具缺失导致的幻觉输出。

### 3.5 改动文件清单（M2）
- 新增：`src/server/runtime-profile.ts`、`src/server/desktop-host.ts`、`tests/daemon-and-bridge.test.ts`
- 修改：`src/server/index.ts`、`src/server/app.ts`、`src/server/drivers/acp-driver.ts`、`desktop/main.cjs`、`scripts/build-app.mjs`、`scripts/activate-local.mjs`、`package.json`

### 3.6 可执行验收命令与门禁清单（M2）
```bash
npm run typecheck && npm run build && npm test
npm run package:mac
```
- [ ] **UI 壳与后台解耦实测**：在跑长任务或 SSE 订阅期间杀掉/重启 Electron 窗口进程，Daemon 进程保持存活，`activeTurn` 正常跑完落库且重新开窗立刻接上输出流。
- [ ] **退出草稿弹窗不再冻死服务端**：触发 `will-prevent-unload` 确认框悬停不点按钮时，同步实测 `curl --max-time 2 http://127.0.0.1:8780/api/v2/health` 在 **`< 50ms`** 内返回 `200`。
- [ ] **沙盒隔离实测**：启动 `DUOLAWORK_PROFILE=dev` 运行在 `8790`，验证其不会覆盖 `~/.config/agent-hub/duolawork-v2.sqlite` 或 `8780` 主服务。
- [ ] **打包冷启动零孤儿**：`npm run package:mac` 通过后，运行 `pgrep -fl "dw2-pkg-smoke"` 为空（无残留测试后台 Daemon）。
- [ ] **MCP 拒绝透明化单测**：模拟 ACP `session/new` 拒绝 MCP 时，`TurnApprovals` 收到明确待审批卡，未确认绝不降级盲跑。

---

## 4. M3 施工单：研发主闭环（Worktree + Git/PR/CI + Claude 双向协议 & Plan Mode）

### 4.1 目标与边界
- 补齐线程级 Git Worktree，彻底代替大仓库拷贝 staging；
- 补齐 `stage / commit / push / pull / log` + 基于 `gh` CLI 的全套 PR / CI / Issue 工具与后台 Watch 唤醒；
- 升级 `ClaudeCliDriver` 为双向持久化 `stream-json`，补齐 `approval_required`、`steerTurn`、`--fork-session` 并修复只读工具集；
- 引入第 4 档权限 `auto_accept_edits` 与独立正交的 `Plan Mode`。

### 4.2 数据库扩展（`src/server/db.ts`）
```sql
ALTER TABLE v2_threads ADD COLUMN workspace_strategy TEXT NOT NULL DEFAULT 'root'; -- 'root' | 'worktree' | 'existing_worktree'
ALTER TABLE v2_threads ADD COLUMN worktree_path TEXT;
ALTER TABLE v2_threads ADD COLUMN branch_name TEXT;
ALTER TABLE v2_threads ADD COLUMN base_ref TEXT;
ALTER TABLE v2_threads ADD COLUMN interaction_mode TEXT NOT NULL DEFAULT 'default'; -- 'default' | 'plan'

CREATE TABLE IF NOT EXISTS v2_thread_pull_requests (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  repository TEXT NOT NULL, -- 'owner/name'
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  last_known_state TEXT,    -- 'open' | 'closed' | 'merged'
  last_head_sha TEXT,
  watch_until TEXT NOT NULL DEFAULT 'off', -- 'off' | 'checks' | 'merged'
  last_checked_at TEXT,
  last_comment_cursor TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(thread_id, repository, number)
);

CREATE TABLE IF NOT EXISTS v2_thread_issues (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  last_known_state TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(thread_id, repository, number)
);
```

### 4.3 线程级 Git Worktree 与 Project 脚本联动
- 扩展 [`src/server/worktrees.ts`](../src/server/worktrees.ts)（复用 `repoLocks` 按仓库路径加锁防 `.git/index.lock` 竞争）：
  - 新增线程级目录规范：`~/.config/agent-hub/worktrees/<projectId>/<branch-slug>`（自动创建且不污染用户桌面工作区）；
  - 新建对话（`POST /api/v2/threads`）支持参数 `workspaceStrategy: 'root' | 'worktree' | 'existing_worktree'`、`baseRef`、`branch`、`startFromOrigin`（优先拉取 `origin/<default-branch>` 最新提交后切分支，若无 remote 则用本地默认分支）；
  - 新建完成后若项目配置了 `runOnWorktreeCreate` 脚本，自动在后台异步触发并推送执行日志；
  - 新增 `POST /api/v2/threads/:id/worktree-handoff`（`{ branch, baseRef?, startFromOrigin? }`）与 `GET /api/v2/threads/:id/worktree-status`；
  - **重要优化**：当同一项目是有效 Git 仓库且需要多 Mate / 多子代理并发写代码时，在 [`workmates.ts`](../src/server/workmates.ts) 优先为其分配独立 Git Worktree，彻底取代大仓库文件拷贝，绕开 4,000 文件限额瓶颈。

### 4.4 完整 Git + 原生 PR / CI / Issue 接口与 MCP 工具
1. **完整本地 Git（扩展 [`src/server/git-workspace.ts`](../src/server/git-workspace.ts) + [`src/web/ChangesPane.tsx`](../src/web/ChangesPane.tsx)）**：
   - 继续严守 `execFile('git', ...)` 零 Shell 拼接 + `safeFilters` + `safeFile` 路径穿越拦截；
   - 新增：`POST /api/v2/threads/:id/git/stage`（`{ paths?: string[], all?: boolean }`）、`unstage`、`commit`（`{ message }`）、`push`（`{ setUpstream?: boolean }`）、`pull`（`{ rebase?: boolean }`）、`GET /api/v2/threads/:id/git/log`。
2. **原生 PR / CI / Issue 引擎（新建 `src/server/pull-requests.ts`、`src/server/issues.ts`）**：
   - 底层全部通过 `execFile('gh', args, { cwd, env })` 调用本机已认证的 `gh 2.95.0`，禁止在日志/异常里泄露 token；
   - 在 [`ScopedTurnMcp`](../src/server/drivers/scoped-turn-mcp.ts) 对对话负责人开放全套工具：
     - PR：`pull_request_list`、`pull_request_read`（`include`: `body`/`checks`/`threads`/`comments`/`diff`）、`pull_request_create`（先 `git push` 再创建 PR 并自动写入 `v2_thread_pull_requests`）、`pull_request_update`、`pull_request_respond`（回复或 resolve/reopen review thread）、`pull_request_review`（强制比对 `expectedHeadSha`）、`pull_request_merge`（强制比对 `expectedHeadSha` + `method: 'merge'|'squash'|'rebase'` + `auto`）、`link_pull_request` / `unlink_pull_request` / `list_thread_pull_requests`；
     - CI 与 Watch：`ci_logs`、`ci_rerun`、`watch_pull_request`（`until: 'checks'|'merged'`）、`unwatch_pull_request`、`thread_worktree_status`、`thread_worktree_handoff`、`thread_worktree_list`；
     - Issue：`list_issues`、`read_issue`、`create_issue`、`comment_on_issue`、`set_issue_state`、`link_issue` / `unlink_issue` / `list_thread_issues`。
   - **PR Watch 调度器**：每 45 秒（仅当存在 `watch_until !== 'off'` 的 open PR 时激活，空闲 0 开销）通过 `gh` 查询 PR 头 SHA、required checks、新评论与冲突变化；仅检测到**新状态变更**时向对应线程投递系统事件并唤醒回合（合入或关闭后自动 `unwatch` 并按项目 `runOnSettle` / `stopOnSettle` 清理）；
   - **UI 集成**：对话顶栏分支旁展示已绑 PR 状态胶囊（PR 号、Checks 成功/失败数、未解决 review 数），点击在右侧面板直接查看 PR 详情、失败 CI 尾部日志、评论线程与一键合并确认按钮。

### 4.5 `ClaudeCliDriver` 双向改造 & 4 档权限 & 一等公民 `Plan Mode`
1. **升级 [`src/server/drivers/claude-cli-driver.ts`](../src/server/drivers/claude-cli-driver.ts)**：
   - 对长会话采用 `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --replay-user-messages --permission-prompts host --forward-subagent-text` 复用双向进程连接池；
   - **彻底移除第 242、275 行 `approval_required` 报错**：捕获 stdout 权限请求帧，经由 `input.onApproval(...)` 投递到 `TurnApprovals` 确认卡片，收到用户决定后立刻通过 stdin 回写允许/本会话允许/拒绝结果；
   - **实现 `steerTurn`**：向活跃运行中的 stdin 写入 `stream-json` 用户消息帧实时插话；
   - **实现原生分叉**：在 [`threads.ts`](../src/server/threads.ts) 分叉时优先调用 `claude --resume <id> --fork-session` 生成真实派生原生会话（`codex` 继续优先 `thread/fork`）；
   - **修复第 359 行只读空工具缺陷**：`read_only` 模式（及 `Plan Mode`）改传 `--permission-mode plan --tools Read,Glob,Grep,WebFetch,WebSearch --strict-mcp-config`，彻底恢复读代码、全局检索与查资料能力。
2. **4 档权限模型（`src/shared/types.ts`、`src/web/PermissionPicker.tsx`）**：
   - 将 `permissionModes` 扩展为：`['full_access', 'auto_accept_edits', 'approval_required', 'read_only']`；
   - **新增 `auto_accept_edits` 全驱动精准映射**：
     - `claude-cli`：`--permission-mode acceptEdits --permission-prompts host`
     - `acp-stdio`：`--mode accept-edits`
     - `codex-app-server`：`approvalPolicy: 'on-request'`, `sandbox: 'workspace-write'`，在请求回调里对工作区内的 `fileChange` 自动回复 `acceptForSession`，仅拦截 `commandExecution` 与工作区外 permissions 弹卡确认！
   - `supportsMemberPermissionMode` 对本机 `codex` / `claude` / `acp` 全量放行以上 4 档（仅无交互渠道的 `webhook-bot` / 非活跃桥接按实提示）。
3. **正交一等公民 `Plan Mode`**：
   - 输入框控制条增加 `Plan` 切换开关（控制 `thread.interactionMode: 'default' | 'plan'`）；
   - `interactionMode === 'plan'` 时，执行前强制采用「只读调研工具集」产出结构化实施计划与待澄清选项卡，消息底部附**「批准方案并开始执行」**（支持切换执行模型后再批准）；点击 `POST /api/v2/threads/:id/approve-plan` 原子切换回 `default` 并立刻开启执行回合。

### 4.6 改动文件清单（M3）
- 新增：`src/server/pull-requests.ts`、`src/server/issues.ts`、`src/web/PullRequestPane.tsx`、`tests/worktree-git-pr.test.ts`、`tests/claude-bidirectional-and-plan.test.ts`
- 修改：`src/shared/types.ts`、`src/server/db.ts`、`src/server/worktrees.ts`、`src/server/git-workspace.ts`、`src/server/workmates.ts`、`src/server/threads.ts`、`src/server/app.ts`、`src/server/drivers/claude-cli-driver.ts`、`src/server/drivers/codex-driver.ts`、`src/server/drivers/acp-driver.ts`、`src/server/drivers/registry.ts`、`src/server/drivers/scoped-turn-mcp.ts`、`src/web/App.tsx`、`src/web/ChangesPane.tsx`、`src/web/PermissionPicker.tsx`、`src/web/ConversationControls.tsx`

### 4.7 可执行验收命令与门禁清单（M3）
```bash
npm run typecheck && npm run build && npm test
```
- [ ] **大仓库 Worktree 零拷贝实测**：在 `/Users/duola/Desktop/applestore`（>50,000 文件 / 4GB）执行创建 Worktree 对话与 `worktree-handoff`，耗时 `< 3 秒` 且 `8780` 服务无阻塞；
- [ ] **Git + PR 全流程**：UI 完成改动勾选 Stage → Commit → Push；Agent 调用 `pull_request_create`、`pull_request_read`、`ci_logs`、`watch_pull_request` 全通；审核/合并未传匹配 `expectedHeadSha` 时必须拒接返回明确冲突；
- [ ] **真实 `claude 2.1.296` 实测**：在 `8790` 沙盒跑通 `approval_required` 弹卡批准/拒绝文件编辑、`auto_accept_edits` 自动放行编辑但停下确认危险命令、`Plan Mode` 只读调研出计划后一键批准执行、`steerTurn` 实时插话。

---

## 5. M4 施工单：调试三大件（内置终端 + 全量 CDP 预览 + 移动端模拟器 + 内联 HTML）

### 5.1 目标与边界
- 补齐内置交互式终端（后端 PTY + 前端懒加载 `xterm.js`），联动 Project 脚本一键启停 Dev Server；
- 把桌面内置预览从 4 工具基础版升满为对标 T3 的多 Tab / 多隔离 Profile / 全量 CDP 1.3 工具集；
- 补齐 iOS Simulator 与 Android Emulator 面板与控制工具；
- 补齐消息流内联 `html_preview` / `html_render`。

### 5.2 详细工程设计与契约
1. **内置交互终端（`src/server/terminals.ts` + `src/web/TerminalPane.tsx`）**：
   - 依赖：`node-pty`（仅标为 server bundle `external` 且随 macOS 打包拷贝+签名），前端 `@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-web-links`（**严格通过 `React.lazy(() => import('./TerminalPane.js'))` 动态按需拆包加载**）；
   - API：`GET /api/v2/terminals`、`POST /api/v2/terminals`（`{ threadId?, projectId?, cwd, command?, scriptId? }`，校验 `cwd` 存在且非受限系统根）、`DELETE /api/v2/terminals/:id`、`POST /api/v2/terminals/:id/resize`、WS `/api/v2/terminals/:id/ws`（维护 `64 KiB` 输出环形缓冲，断线/切Tab 重连立刻回放最近屏显）；
   - 端口识别：匹配标准输出的 `http://127.0.0.1:<port>` / `http://localhost:<port>`，在终端标题栏显示快捷按钮「在预览中打开 `:port`」。
2. **全量 CDP 预览浏览器（扩展 [`desktop/preview.cjs`](../desktop/preview.cjs) + [`src/server/preview-workspace.ts`](../src/server/preview-workspace.ts) + [`src/web/PreviewPane.tsx`](../src/web/PreviewPane.tsx)）**：
   - **多 Tab 与独立登录 Profile**：数据层以 `tabId` 管理多个预览 Tab，按 `profileId` 绑定 `session.fromPartition('persist:duolawork-preview-' + safeProfileId)`（默认每用户 Profile 与日常系统 Chrome 物理隔离）；
   - **CDP 1.3 引擎（基于 `desktop/preview.cjs` 已接入的 `webContents.debugger`）**：
     - 使用 CDP `Accessibility.getFullAXTree` 解析全页无障碍节点映射为稳定 `aria-ref=<ref>`（替代旧的 45 元素 DOM 截断，且兼容 iframe）；
     - 在 `ScopedTurnMcp` 暴露完整 12 工具：`preview_status`、`preview_open`、`preview_navigate`、`preview_resize`（完整手机/平板预设 + `portrait`/`landscape` + `fill`/`freeform`）、`preview_set_appearance`（`dark`/`light`/`system`）、`preview_snapshot`（含 accessibility tree + 控制台错误 + 可选保存 PNG）、`preview_act`（`click` / `type` / `hover` / `select` / `drag` / `upload` / `press` / `scroll`）、`preview_evaluate`（`64 KiB` 返回截断 + 敏感页/密码框脱敏拦截）、`preview_wait_for`、`preview_dialog`（处理 native dialog）、`preview_recording_start` / `preview_recording_stop`（基于 CDP `Page.startScreencast` 存本地录制文件 `<= 50 MiB`）；
   - **授权精简**：当 `thread.permissionMode === 'full_access'` 且目标地址为本机回环（`127.0.0.1` / `localhost` / `[::1]`）时**默认自动允许**当前对话 Agent 控制该预览，取消繁琐的手工逐线程勾选；公网 `https://` 写操作与任何 CAPTCHA 页面继续强制交还人工或停下弹确认卡。
3. **移动端模拟器集成（`src/server/devices.ts` + `src/web/DevicesPane.tsx`）**：
   - 基于本机 `/usr/bin/xcrun`（`simctl list -j devices`、`boot`、`shutdown`、`io booted screenshot`）与 `/opt/homebrew/bin/adb` / Android `emulator`（`list-avds`、`devices -l`、`exec-out screencap -p`），无 Shell 拼接全部 `execFile`；
   - 暴露 `device_list`、`device_open`、`device_close`、`device_screenshot` 给已绑定工作区线程的对话负责人，并在右侧「设备」Tab 展示开启状态与实时截图。
4. **内联 HTML 可视化（`src/server/html-render.ts` + `src/web/HtmlRenderFrame.tsx`）**：
   - `html_preview` 在无头隔离 `WebContentsView`（`width`: 默认 728/390，`appearance`: `dark`/`light`）预检，返回 PNG、实际 `contentHeight` 与控制台输出，拒绝 `100vh` / `height: 100%` 死循环；
   - `html_render` 将自包含 HTML 写入对话消息产物并在聊天气泡上方以 `sandbox="allow-scripts"` 受控 `iframe` 内联呈现，自动同步 DuolaWork 主题 CSS 变量。

### 5.3 改动文件清单（M4）
- 新增：`src/server/terminals.ts`、`src/server/devices.ts`、`src/server/html-render.ts`、`src/web/TerminalPane.tsx`、`src/web/DevicesPane.tsx`、`src/web/HtmlRenderFrame.tsx`、`tests/terminals-preview-devices.test.ts`
- 修改：`package.json`、`scripts/build-app.mjs`、`scripts/package-mac.mjs`、`desktop/preview.cjs`、`desktop/preview-dom.cjs`、`desktop/main.cjs`、`src/server/preview-workspace.ts`、`src/server/app.ts`、`src/server/drivers/scoped-turn-mcp.ts`、`src/web/PreviewPane.tsx`、`src/web/CollaborationSpacePanel.tsx`、`src/web/App.tsx`

### 5.4 可执行验收命令与门禁清单（M4）
```bash
npm run typecheck && npm run build && npm test
npm run package:mac
```
- [ ] **懒加载包体红线核验**：检查 `dist/web/index.html` 中**绝无** `<script>` 或 `<link rel="modulepreload">` 指向 `xterm` 相关 chunk；首屏 `entryGzipBytes < 160 KiB`。
- [ ] **打包版 PTY 真机验证**：运行 `npm run package:mac` 产出的 `dist/mac/DuolaWork.app`，确认 `node-pty` 在 macOS codesign 后无签名失效/权限拒绝报错，真实创建终端执行 `pwd && node -v` 正常回显且刷新页面回放缓冲正常。
- [ ] **预览浏览器全量工具验证**：单测/Playwright 验证多 Tab、独立 Profile、CDP `aria-ref`、`preview_evaluate`、`preview_wait_for`、`preview_dialog`、录屏导出；验证遇到 `.g-recaptcha` / `.cf-turnstile` 时立即拒绝并停下报人工处理。
- [ ] **模拟器验证**：在绑定 `/Users/duola/Desktop/applestore` 的测试线程内成功调用 `device_list` / `device_open` / `device_screenshot` 并能在右侧「设备」Tab 看到 PNG 截图。
- [ ] **内联 HTML 验证**：`html_preview` + `html_render` 在浅/深色切换下自动适配配色，无横向滚动条与高度塌陷。

---

## 6. M5 施工单：跨线程 FTS5 检索 + 受控 `delegate_task` + T3 历史迁移

### 6.1 目标与边界
- 实现零 Token 消耗的跨线程全文检索与跨线程上下文流转（Launch / Read / Send / Fork / Merge Back）；
- 实现带**并发上限、递归深度、一键总刹车**硬护栏的 `delegate_task` 子代理委托；
- 审计外部工作区 Skills 兼容性并提供 T3 历史归档导入脚本。

### 6.2 数据库与硬护栏契约（`src/server/db.ts`、`src/server/delegations.ts`）
```sql
CREATE VIRTUAL TABLE IF NOT EXISTS v2_thread_messages_fts USING fts5(
  message_id UNINDEXED,
  thread_id UNINDEXED,
  thread_title,
  body,
  tokenize = 'unicode61'
);
-- 配合 v2_thread_messages INSERT/UPDATE/DELETE 及 v2_threads UPDATE title 触发器与首次全量回填迁移

CREATE TABLE IF NOT EXISTS v2_delegations (
  id TEXT PRIMARY KEY,
  parent_thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  parent_attempt_id TEXT,
  child_thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  role TEXT NOT NULL,           -- 'implementation' | 'research' | 'review' | 'design' | 'test' | 'general'
  member_id TEXT NOT NULL REFERENCES v2_members(id),
  model_json TEXT,
  isolation TEXT NOT NULL DEFAULT 'shared', -- 'shared' | 'worktree'
  worktree_path TEXT,
  branch_name TEXT,
  status TEXT NOT NULL DEFAULT 'working',   -- 'working' | 'waiting_for_children' | 'completed' | 'failed' | 'canceled'
  summary TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_delegations_parent ON v2_delegations(parent_thread_id, status);
```
**3 道防止额度失控与无限套娃的硬护栏**：
1. **单父线程并发上限**：同一 `parent_thread_id` 下同时 `status IN ('working', 'waiting_for_children')` 的子代理上限默认 **`3`**（允许在全局设置中按 `1..6` 调整，超限调用直接返回结构化受限提示）；
2. **递归深度硬封顶 `1`**：`isDelegatedChildThread(threadId)` 为 `true` 的子线程默认**不注入** `delegate_task` 工具，防止子代理再无限分裂子代理；
3. **前端实时进度条 + 一键级联急停**：父线程头部实时显示「运行中的子代理（N）」徽标、各自模型/角色/Worktree 信息与总止损按钮；点击「全部停止」通过 `POST /api/v2/threads/:id/delegations/cancel-all` 1 秒内级联 `abortTurn` 并清理对应 Worktree 监听。

### 6.3 MCP 工具与迁移工具
- **子代理委托工具**：`orchestrator_capabilities`、`delegate_task`、`task_status`、`task_cancel`（支持 `async` 完成后自动递交结构化汇报唤醒父线程，以及 `wait` 同步等待，支持 `submit_output` JSON Schema 校验）；
- **跨线程检索与上下文流转**：`thread_list`、`thread_search`（走 `v2_thread_messages_fts` 毫秒级命中）、`thread_read`、`thread_launch`、`thread_send`、`thread_transfer`（`fork` / `merge_back`）；
- **T3 迁移辅助**：
  - 审计 `codex-driver.ts`、`claude-cli-driver.ts`、`acp-driver.ts`，确保工作区下的 `.agents/skills/`、`CLAUDE.md`、`AGENTS.md` 默认正常加载；
  - 新建一次性迁移脚本 `scripts/import-t3-archive.mjs`：读取用户提供的 T3 导出目录/SQLite（只读打开，绝不改写 T3 原库），支持将历史线程按项目导入为 `v2_archives`（只读历史可检）或协作空间参考文档。

### 6.4 改动文件清单（M5）
- 新增：`src/server/delegations.ts`、`scripts/import-t3-archive.mjs`、`tests/delegations-and-fts.test.ts`
- 修改：`src/server/db.ts`、`src/server/threads.ts`、`src/server/app.ts`、`src/server/drivers/scoped-turn-mcp.ts`、`src/server/drivers/{claude-cli-driver,codex-driver,acp-driver}.ts`、`src/web/App.tsx`

### 6.5 可执行验收命令与门禁清单（M5）
```bash
npm run typecheck && npm run build && npm test
```
- [ ] **并发与深度护栏单测**：验证第 4 个并发 `delegate_task` 被精确拒绝、子代理上下文内无 `delegate_task` 工具、父线程「一键全部停止」可级联终止子回合；
- [ ] **Worktree 子代理协同实测**：主线程向 2 个 `isolation: 'worktree'` 子代理并行派发「前端重构」与「单测编写」，互不冲突并在完成后自动汇总唤醒主线程完成最终集成；
- [ ] **FTS5 性能**：注入模拟历史消息样本后检索延迟 `< 50ms`；
- [ ] **历史导入脚本验证**：跑通 `scripts/import-t3-archive.mjs --dry-run` 与隔离库导入，确认零修改 T3 源库、幂等重复执行不产生重复记录。

---

## 7. 客观边界登记表（连 T3 也无法彻底解决的问题，禁止过度工程）

> **致接手 Agent**：以下 6 类问题受限于单机物理规律或上游闭源厂商架构，即使原版 T3 Code 也无法彻底根除。**请直接按表内“缓解策略”实现，切勿试图强行突破造成死锁、数据损坏或触犯安全红线。**

| 编号 | 边界问题 | 为什么连 T3 也无法彻底解决？ | DuolaWork v4.0 规定缓解策略 |
| :--- | :--- | :--- | :--- |
| **K1** | **单机 Local-First 的物理离线边界** | 本地 Git 仓库、Xcode 模拟器、CLI 凭证只存在于这台 Mac；合盖休眠/关机/断网时本机服务物理不可达。 | 需要 7×24 准时运行的任务（如 `Xhunter` 日报）继续挂在云端 VPS `ExecutionNodeRecord`；Mac 开着遥控期间由 `powerSaveBlocker` 防自动休眠。 |
| **K2** | **重启 Server Daemon 自身时的管道瞬断** | M2 已保证重启桌面壳零中断；但若修改了 `src/server/` 必须重启 **Daemon 进程自身**，OS 必定断开其子进程 stdio 管道（T3 更新核心后台服务同样中断运行中回合）。 | 日常改 DuolaWork 自己强制走 **`8790` dev 沙盒**；生产 `8780` 升级严格走 **Draining** 等待活跃回合归零再切换。 |
| **K3** | **上游 CLI 协议漂移、风控与黑盒限流** | Claude / Codex / Agy 高频闭源升级，429 限流、账号风控或版本小改无法由工作台控制。 | 保持 Driver 薄封装 + 真实错误透传不吞错（禁止隐式静默降级）；限流时一键切换另一家成员通过 `handoff.ts` 接力。 |
| **K4** | **跨厂商切换模型的 KV Cache 断层** | OpenAI、Anthropic、Google 的隐状态缓存互相物理隔离，跨模型切换必然重新建立上下文（T3 同样靠摘要交接）。 | 保留 `handoff.ts` 48KB（`16,000` tokens）增量交接；深度开发尽量固定主模型，交叉审查改用 `delegate_task` 派生子代理。 |
| **K5** | **公网 CAPTCHA 与系统 Chrome 登录态隔离** | 严禁绕过反爬/人机验证，且直接读日常 Chrome Profile 属于严重凭证泄漏隐患（T3 同样禁止）。 | 隔离分区内支持多命名 Profile 持久化登录态（用户手动登录一次长期有效）；遇到 CAPTCHA 立即停下交给人工操作预览窗。 |
| **K6** | **同一工作区内人机并发写入的覆盖冲突** | 本地磁盘文件不是 CRDT；外部 IDE 与 Agent 同时改同一工作区同一文件必然互相覆盖。 | Agent 改代码首选/默认独立 **Git Worktree**；同目录保持每会话单活跃写回合，提交前在 Git 改动面板复核 diff。 |

---

## 8. 全量迁出终极总验收清单（M1–M5 全部完工 Sign-Off）

全部 5 个阶段合入 `main` 后，接手 Agent 必须逐项执行并出示真实命令输出与截图证据方可视为交接完结：

1. **全量构建、类型、预算与测试矩阵全绿**：
   ```bash
   npm run typecheck
   npm run build
   npm test
   cd mobile && npm run typecheck && npm run build && npm test && cd ..
   npm run package:mac
   ```
   - [ ] `npm run build` 成功，首屏 `entryGzipBytes < 160 KiB`，`index.html` 无 `xterm` 预加载；
   - [ ] 服务端全部单元测试、Playwright UI 集成测试、Mobile UI 测试 **100% PASS（0 fail / 0 skip）**；
   - [ ] `npm run package:mac` 完成签名并在隔离环境下通过冷启动 + PTY + 持久化冒烟。

2. **研发真实场景闭环验收（本地沙盒 / 真实仓库）**：
   - [ ] 打开 `/Users/duola/Desktop/applestore`（>5 万文件大仓）：发送消息毫秒响应零卡顿；一键新建/迁出 Worktree 分支 `< 3s`；UI 完成 diff 查看、Stage、Commit、Push，并成功关联/读写 PR 与调起 iOS/Android 模拟器截图；
   - [ ] 在真实 `claude`、`codex`、`agy` 成员上分别完成：`approval_required` 弹卡批准/拒绝、`auto_accept_edits` 自动放行编辑只拦命令、`Plan Mode` 只读出计划再批准执行、`steerTurn` 实时插话；
   - [ ] 触发一次 `DUOLAWORK_PROFILE=dev`（`8790`）自托管开发调试，证实对运行中的 `8780` 生产主控台零影响。

3. **工作流与既有资产零回归验收**：
   - [ ] 检查左侧边栏：上半区 100% 仅显示置顶 + 项目分组会话列表（无任何 `.nav-home` 占位，无定时任务图标），底部「设置」中心 6 个 Tab 均可正常读写；
   - [ ] 检查已有定时任务（如 `Xhunter` 日报）、右侧协作空间资料与版本、DuolaBase 连接器与 Vault 凭证、手机端连接与推送通知，均保持原有数据与功能 100% 正常；
   - [ ] 本地生产版本通过 `npm run activate:local` 优雅 Draining 激活上线，`/api/v2/health` 返回正常且新版本生效。

---

## 9. 可直接复制的 Agent 交接启动提示词

把下方整段直接发给接手开发的 Agent 即可开始施工：

```text
请严格按照 `/Users/duola/Desktop/Xduola/32号-Agent-Hub/docs/duolawork-v4-agent-handoff.md` 执行 DuolaWork v4.0 研发全场景迁入与侧边栏重构开发。

关键执行要求：
1. 在动手写任何代码前，先完整通读该交接文档第 0–8 章（重点阅读第 1 章的 5 个工程陷阱预警与第 7 章 K1–K6 边界表，严禁重踩坑）。
2. 所有产品需求已全部拍板定稿：左侧边栏上半部分 100% 只留会话列表（置顶 + 按项目折叠分组），不要在侧栏为定时任务或任何配置项保留独立按钮/小图标，全部配置统一收进底部「设置」中心。
3. 严格按 M1 → M2 → M3 → M4 → M5 的阶段顺序分批实现；不允许砍功能或做降级实现。
4. 每个阶段完成后，必须跑通该阶段文档列出的全部自动化测试、构建打包门槛与 Playwright/真机实测门禁，确认全绿后提交一个干净独立的 commit，并向我汇报该阶段可核实的命令结果与截图证据，再继续下一阶段。
```

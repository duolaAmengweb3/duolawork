# DuolaWork v4.1 设计与实施规范：会话右上角一页状态看板 + 全局极简界面重构

> 版本：v4.1-spec（2026-12-07）  
> 适用范围：DuolaWork 桌面端（Electron / Web）与移动端（Capacitor Android/iOS）  
> 文档定位：**开发防偏契约**——后续代码落地必须严格遵守本规范的产品边界、交互原则与视觉纪律，禁止擅自加回已否决的设计或衍生重型概念。

---

## §1 目标与核心产品边界（防偏总则）

本迭代包含两个紧耦合的模块：
- **Module A · 会话右上角一页状态看板（`ThreadStatusHud`）**：将与当前会话（含主会话与旗下全部 Mate）绑定的 **唤醒 / 任务 / 待办** 收拢为对话区右上角的一体化轻看板。
- **Module B · 全局界面极简重构（Global Minimalism & Single-Row Header Cleanup）**：解决当前界面区块色差杂乱、分割线/边框过多、顶栏堆叠成三行、输入区按钮与文案冗余的问题，回归统一、安静、低噪音的双色阶工作台。

### 绝对产品红线（不可违背）

1. **严禁把「会话状态看板」拆成 3 个 Tab**：
   - 用户明确拒绝了 Tab 切换式设计。展开后必须是**一页纵向平铺的极简看板**（自上而下：`唤醒 → 任务 → 待办`），点开零切换、一眼扫清。
2. **「待办」定位于模糊的、未成型的备忘与决策点，严禁「转任务」按钮**：
   - 待办不是结构化项目管理，也不是任务的草稿表单；很多时候只是”待会儿回头核对一眼 / 接着聊一句”的模糊想法。
   - 看板里的待办条目**禁止**出现「转任务」「立项」按钮。真需要正式指派任务时，用户在对话中聊清楚后自然发起，或点任务区头 `+ 指派`。
3. **待办操作必须使用中性动词「引用」，禁止锚定单一场景词（如「继续拆」）**：
   - 点条目右侧「引用」的唯一职责是：**把这条待办作为轻量引用卡片/标签带入下方输入框，并聚焦光标**，后续由用户自由决定是追问、让 Agent 直接处理、还是转发给某个 Mate。
4. **先减法、再功能**：
   - 全新功能不能重新制造顶栏按钮堆积与多色块堆叠；原本顶栏的 `指派任务` 与 `唤醒` 按钮、压低聊天区的 `WorkMateControls` 横条、底部重复的 `ActiveWatchStrip` 均收口进右上角看板，实现净减负。

---

## §2 Module A：会话右上角一页状态看板（ThreadStatusHud）

### 2.1 数据模型与持久化（[src/server/db.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/db.ts)）

#### 表设计：`v2_thread_todos`
待办按**会话家族（`main_thread_id`）**共享存储，通过 `workmates.mainThreadId(threadId)` 归一化——无论在主会话还是任意 Mate 标签下添加、勾选、引用待办，主会话与全部 Mate 看到同一份实时待办清单。

```sql
CREATE TABLE IF NOT EXISTS v2_thread_todos (
  id TEXT PRIMARY KEY,
  main_thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  source_thread_id TEXT,
  source_message_id TEXT,
  source_label TEXT,
  created_by TEXT NOT NULL DEFAULT 'user' CHECK (created_by IN ('user', 'agent')),
  position REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_thread_todos_main_status
  ON v2_thread_todos(main_thread_id, status, position ASC, created_at DESC);
```

字段约束说明：
- `title`：简洁单行/短句文本（服务端 trim 后限制 1–500 字符），不强加描述、截止时间、优先级等重字段。
- `source_thread_id` / `source_message_id` / `source_label`：可选的消息锚点。例如从消息动作「+ 记为待办」触发，或 Agent 调工具并传入 `sourceMessageId` 时，服务端填充来源会话短 ID / 作者时间标签（如 `23:02`、`M15 · 23:02`）。如果目标消息被删除，查询列表时保留显示或温和降级为「随手记」，绝不报错崩溃。
- `position`：新增默认取当前 `open` 最小 `position - 1` 或时间戳负序，保证最新记下的待办排在最前；同时留好轻量排序扩展位。
- 关联清理：随 `v2_threads` 行删除通过 `ON DELETE CASCADE` 自动清理；归档会话时一并保留只读快照或跟随主会话生命周期，不遗留孤儿数据。

---

### 2.2 共享类型、服务层与 API / SSE 契约

#### 共享类型（[src/shared/types.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/shared/types.ts)）
```ts
export type ThreadTodoStatus = 'open' | 'done';

export interface ThreadTodoRecord {
  id: string;
  mainThreadId: string;
  title: string;
  status: ThreadTodoStatus;
  sourceThreadId?: string | null;
  sourceMessageId?: string | null;
  sourceLabel?: string | null;
  createdBy: 'user' | 'agent';
  position: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
}
```

#### 服务端模块（新增 `src/server/thread-todos.ts`）与路由（[src/server/app.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/app.ts)）
- **`ThreadTodosStore`（`src/server/thread-todos.ts`）** 封装：
  - `list(threadId, opts?: { includeDone?: boolean }): ThreadTodoRecord[]`
  - `create(threadId, input: { title, sourceThreadId?, sourceMessageId?, createdBy? }): ThreadTodoRecord`
  - `update(threadId, todoId, patch: { title?, status? }): ThreadTodoRecord | null`
  - `remove(threadId, todoId): boolean`
  - 每次写操作（create / update / remove）均校验 `todo.mainThreadId === workmates.mainThreadId(threadId)`，防止跨会话越权，并触发回调通过现有 SSE 总线广播 `thread.todos_updated`（载荷 `{ mainThreadId, todos }`）。
- **REST API**（复用现有鉴权与 `:id` 解析，支持短 ID 与 UUID，且主会话与 Mate ID 均可读写同一家族）：
  - `GET /api/v2/threads/:id/todos` → `{ mainThreadId, todos }`
  - `POST /api/v2/threads/:id/todos` → `{ todo, todos }`
  - `PATCH /api/v2/threads/:id/todos/:todoId` → `{ todo, todos }`
  - `DELETE /api/v2/threads/:id/todos/:todoId` → `{ deleted: true, todos }`
- **移动端适配一致性**：[src/server/app.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/app.ts) 的同一套 REST API 与 SSE `thread.todos_updated` 同时服务桌面端与 Mobile，确保手机端切后台/重连时状态即时一致。

---

### 2.3 Agent 内置待办工具（[src/server/thread-tools.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/thread-tools.ts)、[src/server/threads.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/threads.ts)）

为支持用户在对话里自然说出「先把另外两项记进待办，我们先聊第一项」，新增 2 个轻工具到 `THREAD_ORCHESTRATION_TOOLS`：

1. **`thread_todo_list`**（加入 `THREAD_READ_NAMES`，只读模式可用）：
   - 参数：`{ includeDone?: boolean }`（默认 `false`）
   - 返回：`{ mainThreadId, openCount, doneCount, todos }`
2. **`thread_todo_manage`**（写权限回合可用）：
   - 参数：`{ action: 'add' | 'complete' | 'reopen' | 'delete', title?: string, todoId?: string, sourceMessageId?: string }`
   - 行为：
     - `add`：必填 `title`；可选传 `sourceMessageId`（未传时可自动关联当前回合触发用户消息或最近一条有效消息），`createdBy: 'agent'`；
     - `complete` / `reopen`：必填 `todoId`，切换为 `done` / `open`；
     - `delete`：必填 `todoId`；
   - 每次变更立即触发 `thread.todos_updated` SSE，用户右上角看板徽标与清单实时更新。
3. **上下文注入原则**：不在每轮 prompt 塞入全量待办列表造成 token 浪费，仅在系统能力说明中追加一行极简提示（例如：`用户提到暂存想法、稍后确认事项或未决策点时，可用 thread_todo_manage / thread_todo_list 维护当前会话待办。`）。

---

### 2.4 一页状态看板 UI 与交互规范

组件拆分：新增 [src/web/ThreadStatusHud.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/ThreadStatusHud.tsx)（供桌面端与移动端 Drawer 复用），样式归入 [src/web/styles/conversation.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/conversation.css) 与 [mobile/src/shell.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/mobile/src/shell.css)。

#### 桌面端布局与形态：宽屏居中三区常驻 + 窄屏/协作空间自适应折叠

1. **中间对话与输入区居中限宽**：
   - 将中间消息时间线与底部输入框统一限制在居中可读宽度（`max-width: 740–760px`），解决宽屏下视线跨度过长及用户气泡紧贴右边缘的问题，并在左右两侧自然留出呼吸空间。
2. **宽屏默认「双翼对称浮卡」常驻态**（主区可用宽度 `>= 1200px` 且未打开右侧「协作空间」时）：
   - **左翼（`184–200px` 宽）**：雕塑感浮卡组（`对话与 Mate` 浮卡 + 可选 `会话资料` 微卡），彻底告别竖线干线与裸圆点；
   - **右翼（`224–300px` 宽）**：只要主区空间足够（宽屏双翼模式下），右侧「会话状态」浮卡默认保持常驻展开（即使当前会话暂无唤醒、任务或待办也同样展开，方便直接安排唤醒、指派任务或随手记待办），与居中对话流零重叠、绝不遮挡消息；右上角提供 1 键 `⌃ 收起` 进入专注模式（空态收起为 `+ 待办 / 状态`，有活跃项时收起为极简胶囊）。
3. **专注模式 / 窄屏 / 打开「协作空间」自适应折叠态**：
   - 当用户点击 `⌃ 收起`、窗口变窄（主区可用宽度 `< 1200px`）、或手动展开右侧「协作空间」时，右翼看板自动退回右上角紧凑毛玻璃胶囊（高度 `30px`、`border-radius: 999px`、仅显示非 0 项与实时呼吸倒计时 `tabular-nums`）；点击胶囊可悬浮展开，点聊天空白区自动收起。
4. **视觉语言统一**：左右双翼浮卡共享完全一致的 `14px` 圆角、通透轻面层（`var(--popover)`）、柔和双层阴影与 `1px` 极淡边框；内部**无灰底标题栏、无区块横分割线、无树状连接线、无嵌套描边**。

#### 看板一页三区块内容清单
- **区块 1 · 唤醒**（如无生效中唤醒，默认仅展示标题行 `唤醒` + 右侧 `+ 安排`，不占高度）：
  - 若有生效中唤醒：柔和浅绿微底条 + 呼吸绿点 + 目标名称（如 `巡检 M15`）+ `每 10 分 · 剩 08:14 (23:13)` + **`查一次`** + **`×`** 取消；
  - `+ 安排` 复用现有定时唤醒编辑表单（支持编辑周期与终止条件）。
- **区块 2 · 任务**（如无进行中/待确认任务，仅展示标题行 `任务` + 右侧 `+ 指派`）：
  - 若有活跃任务：每条 1 行，左侧 `18–20px` SVG 环形进度条 + 任务名 + `负责人 · 状态 Done/Total`；点击跳转到该任务执行会话或打开右侧任务详情面板。
- **区块 3 · 待办**（永远在最易触达的主视野区）：
  - 顶部一体化无按钮录入行：`+ 记一条待办或想法…`，回车直接提交创建；
  - **Open 列表**：圆形勾选框（click → 完成/恢复） + 简洁标题 + 淡色来源锚点（如 `来自 23:02 ↗`，点击滚动并高亮原消息，跨 Mate 先切会话再定位） + 右侧 **`引用`**（始终可点，桌面悬停更亮、移动端常显轻态）与 **`×`** 删除（悬停显现）；
  - **Done 折叠区**：底部单行 `▸ 已完成 N`，默认折叠，展开可恢复勾选或删除。

#### 对话内快速录入与引用闭环
1. **消息头动作**：在每条对话消息头部（`转发` 旁），增加 **`+ 记为待办`**；点击可直接写入并带入该条消息摘要/首句作为初始标题（可立即微调或直接落库），绑定 `sourceThreadId` + `sourceMessageId`。
2. **「引用」回填机制**：点击待办 `引用`，仅将其写入当前会话输入框的待办引用 chip（复用与 `composer-references` 一致的视觉位，发送时将 `[引用待办: <title> (id)]` 作为上下文随消息一并发送给 Agent），绝不预设 prompt 模版文字。

#### 旧入口清理（必须同步拆除）
- 移除顶栏原 `指派任务` 按钮（`App.tsx` ~L3995–4007）；
- 移除顶栏原 `唤醒` 按钮（`App.tsx` ~L4028–4045）；
- 移除会向下推挤聊天区的大块 `WorkMateControls` 横条（`App.tsx` ~L4075）；
- 移除聊天区底部的重复 `ActiveWatchStrip`（`App.tsx` ~L4810），原调度设置能力全部内聚进 `ThreadStatusHud` 的「唤醒」区块。

#### 手机端适配（390×844 Capacitor Shell）
- 手机顶栏下方保留一条超紧凑单行摘要条（与胶囊同内容：`● 08:14 | 任务 1 | 待办 2`，全空时显示极淡 `+ 待办`）。
- 点击后从底部弹起 `MobileSheet` 半屏抽屉，渲染同一个一页看板内容；待办的 `引用` 与 `×` 操作不依赖 hover，保持低对比度常显以免手机误触或找不到。

---

## §3 Module B：全局界面极简重构（Global Minimalism）

对照用户截图指出的 4 个视觉与信息噪音痛点，本次同步落地全局极简重构：

### 3.1 严格双色阶统一（[src/web/styles/coss-theme.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/coss-theme.css)、[src/web/styles/conversation.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/conversation.css)、[src/web/styles.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles.css)）
- **左侧边栏（Tone 1）**：统一使用 `var(--sidebar)`，内部仅用纯中性半透明微底表达 hover / active 选中态（选中项为干净的 `var(--card)` 轻阴影白卡）。
- **右侧整个主区（Tone 2）**：Mate 标签条 + 会话顶栏 + 聊天背景 + 输入区外围底面**全部统一为 `var(--background)`**，彻底消除当前蓝灰色 Mate 标题条、冷蓝色气泡（`#edf3ff`）以及各种过时的硬编码 `#f7f8fb` / `#edf0f5` / `#e8edfb`。
- **用户消息气泡**：由高饱和蓝底蓝框 `#edf3ff` / `#e5ecfa` 改为与系统一致的中性柔和面层 `var(--muted)`（无边框或极淡边框）。

### 3.2 去掉多余的线条与嵌套框
- **左侧项目分组**（[src/web/styles/conversation.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/conversation.css#L2506-L2536)）：
  - 删除 `.channel-list > section + section` 的 `border-top` 横向分割线，改为 `14px` 干净留白；
  - 删除 `.project-group-items` 的 `border-left` 左侧竖线，改靠轻微左缩进表达层级；
- **顶部 Mate 条 & 左翼 Mate 浮卡**：
  - 宽屏默认模式下**彻底取消**顶部 `.mate-tabbar-shell` 整条横向占位（连同其灰底条、底边框、仿浏览器缺口描边一并移除），将「主对话 + Mate」升级为左翼**雕塑感圆角浮卡**（彻底无树状连接线、无裸圆点、无左下角横线刻度）；
  - 仅在窄屏（`< 1200px`）或打开「协作空间」时的自适应降级态下，在单行顶栏下方展示极简无框圆角胶囊切换条；
- **主区头部分割线**：
  - 取消 `.comm-header` 顶到边的粗 `1px` 底线，在单行顶栏下方仅保留一条水平内收 `16–18px`、极低不透明度的呼吸线；
- **侧栏底部边框 / 搜索框描边**：去硬描边，改为柔和无框填充面。

### 3.3 顶栏压成严格单行 + 左翼「对话与 Mate / 会话资料」双浮卡布局（[src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L3900-L4048)、[src/web/ThreadProjectBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/ThreadProjectBar.tsx)、[src/web/MateTabBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/MateTabBar.tsx)）

**为什么旧版顶栏看着分三行，以及桌面全貌怎么摆？**
当前 [src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L3922-L3978) 在 `.comm-header` 内垂直堆了 `<h1>` 标题行 + `<p>` 元信息行 + `ThreadProjectBar` 换行盒，上方还横着 `.mate-tabbar-shell`。

**v4.1 重构结构：严格单行顶栏（46px） + 左右双翼对称浮卡空间布局**：
```text
[侧栏折叠] [头像+绿点] Appstore [T16] / 📁 applestore  ⎇ main ⌄                    [协作空间]
───────────────────────────────────────────────────────────────────────────────────────────────
┌ 对话与 Mate        + ┐                                        ┌ 会话状态              ⌃ ┐
│ [C●] 主对话     T16 │                                        │ 唤醒 1             + 安排 │
│      Codex · 决策   │          居中对称对话阅读流               │ [● 巡检 M16 08:14 查一次] │
│ [C●] Mate（默认）M16 │           (max-width ~740px)             │ 任务 1             + 指派 │
│      执行中 · 35 项 │                                        │ [◌ 五项反馈修复与验收]    │
│ [A●] 真机验收    M17 │                                        │ 待办 2 [+ 记一条待办…]    │
└─────────────────────┘                                        └──────────────────────────┘
┌ 会话资料           2 ┐     [ 居中极简输入框 ]
│  回复全文与发送记录  │
│  soledex-build.log  │
└─────────────────────┘
```
- **左翼双浮卡（`184–200px` 宽，与右翼「会话状态」浮卡同款 `14px` 圆角、通透面层与轻阴影，零连接线条与刻度线）**：
  1. **「对话与 Mate」浮卡**：顶部标题 `对话与 Mate` + 右上角 `+`（新建 Mate）；每项采用真实 **Agent 圆角方头像（`24px`，按平台区分 Codex / Claude / Gemini 视觉）+ 头像右下角状态角标点**（主对话绿点、运行中呼吸蓝点、待审批琥珀点、空闲灰点）+ 名称 & 短 ID（`T16` / `M16`）+ 一行微状态（如 `执行中 · 35 项` / `空闲`）；当前选中项以柔和填充卡凸显，悬停出现编辑名称/自定义短 ID 图标；
  2. **「会话资料」微卡**（仅当当前对话组协作空间存在未删除资料时自动出现，空时不占空间）：紧凑列出当前对话组共享协作空间内按置顶与更新时间排序的最近 4 条文档/文件/链接（右上角显示实际资料总数），点击直接打开右侧协作空间并聚焦该资料。
- **单行顶栏细节**：
  - 成员头像缩至 `22–24px`，右下角 `7px` 绿点直接表达在线状态（删掉 `在线` 文字）；
  - 标题支持直接点击重命名（隐藏默认 `✏️`）；
  - 工作目录仅显示末端目录名（tooltip 看完整路径），分支 selector（[ThreadProjectBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/ThreadProjectBar.tsx)）去边框并入同一行；
  - 顶栏不再放 `指派任务` 与 `唤醒`，右侧仅保留 `协作空间` 按钮（及活跃时展示的 `DelegationPanel`）；
- **窄屏 / 展开「协作空间」响应式切换**：
  - 主区宽度 `< 1200px` 或展开右侧「协作空间」时，左翼自动平滑折叠为顶栏下方 1 行紧凑无框胶囊条，右翼看板自动收起为右上角紧凑胶囊，绝不挤压对话区；手机端继续沿用顶栏摘要条 + 底部 `MobileSheet`。

### 3.4 输入区减负（[src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L4908-L5287)）
- **撤掉 `.composer-quick-mentions` 7 成员带框按钮墙**：不再把 Codex / Gemini / grok1 / Claude / Dot / `全部 13 位` 平铺占一大块高度；
- **撤掉 `.composer-recipient` 整行说明**：去掉 `💬 当前对话由 Codex 承接` 行；
- **合并为 1 个紧凑成员切换器**：在输入区左下角放置 `[Avatar Codex ⌄]`，点击弹出清爽的成员选择浮层（列表内展示各成员在线状态与额度，如 `Codex · 周 36%`；当前成员额度仅在有告警/需要关注或悬停/打开选择器时展示，也可保留极轻的 `36%` 微字在右侧权限旁）；
- **输入栏底部唯一一行工具栏**：
  - 左：`[Avatar Codex ⌄]` · `[模型 ⌄]` · 图片 · 上传文件 · `@` 引用资料；
  - 右：`全自动 ⌄`（PermissionPicker）· `Plan` · `[↑]` 发送按钮。

### 3.5 冗余文案逐项清理对照表

| 模块 | 当前文案 / 元素 | 位置 | v4.1 处理方式 |
|---|---|---|---|
| 侧栏品牌副标题 | `多 Agent 协作台` | [i18n.ts#L40](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/lib/i18n.ts#L40) / [App.tsx#L3511](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L3511) | **删除副标题**，仅保留简洁 logo + `DuolaWork` |
| 侧栏筛选 0 计数 | `进行中 0`、`待确认 0` | [App.tsx#L3563-L3573](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L3563-L3573) | 数值为 `0` 时隐藏徽标，仅在 `> 0` 时显示计数 |
| 侧栏分组计数 | 空分组数字 `0`（如 `通用对话 0`） | `ProjectThreads.tsx` | 数量为 `0` 时隐藏；且新建按钮 `+` 默认隐藏，悬停分组行才显现 |
| 顶栏状态词 & 编辑图标 | `● 在线` 文字、常驻 `✏️`、`Codex` 文字行 | [App.tsx#L3942-L3959](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L3942-L3959) | 绿点集成到头像右下角；`✏️` 改为悬停/点击标题触发 |
| 顶栏完整绝对路径 | `/Users/duola/Desktop/Xduola` | [App.tsx#L3968-L3970](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L3968-L3970) | 仅显示末端目录名 `Xduola`，tooltip 保留完整路径 |
| Mate 标签重复字样 | 主对话标签的 `T15`、`+ 新建 Mate` | [MateTabBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/MateTabBar.tsx) | 「主对话」仅显示状态点 + 名称（顶栏已有 `T15`）；`+ 新建 Mate` 简为 `+` 图标按钮（tooltip 保留） |
| 输入框上方承接说明 | `当前对话由 {name} 承接` | [i18n.ts#L77](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/lib/i18n.ts#L77) / [App.tsx#L4911](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L4911) | **整行删除**，由左下角 `[Avatar Codex ⌄]` 直接表达当前对接者 |
| 输入框占位提示后缀 | `发消息给 {name}（支持粘贴或拖拽图片）…` | [i18n.ts#L78](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/lib/i18n.ts#L78) | 精简为 **`给 {name} 发消息…`** |
| 工具栏快捷键废话 | `Enter 发送 · Shift + Enter 换行` | [App.tsx#L5225](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L5225) | **删除** |
| 最底边栏废话 | `本机工作区已同步` / `原生 Agent 协同执行` | [App.tsx#L5284-L5287](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx#L5284-L5287) | 正常连接时**隐藏底栏**，仅在 `streamDisconnected` 断线重连异常时显示温和提示 |

---

## §4 分阶段实施路线、文件清单与验收标准

### 4.1 实施步骤
1. **Phase 1 · 后端待办引擎与 Agent 工具**
   - [src/server/db.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/db.ts)：新增 `v2_thread_todos` 表与索引。
   - [src/shared/types.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/shared/types.ts)：新增 `ThreadTodoStatus`、`ThreadTodoRecord`。
   - 新增 `src/server/thread-todos.ts`：待办 CRUD、主会话家族归一化、来源锚点解析、`thread.todos_updated` 事件广播。
   - [src/server/app.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/app.ts)：挂接 `ThreadTodosStore`、4 个 REST 接口及 SSE 订阅推送。
   - [src/server/thread-tools.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/thread-tools.ts) & [src/server/threads.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/server/threads.ts)：接入 `thread_todo_list`、`thread_todo_manage` 与 1 行能力说明。
2. **Phase 2 · 右翼常驻状态看板 & 左翼 Mate/产物浮卡（桌面 + 手机端）**
   - 新增 `src/web/ThreadStatusHud.tsx`：实现一页状态看板（唤醒 + 任务 + 待办）、宽屏默认常驻右侧留白区、专注收起胶囊、静默空态、协作空间展开时自动折叠以及移动端底部抽屉复用。
   - 重构 [src/web/MateTabBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/MateTabBar.tsx)：支持宽屏左翼**对称浮卡**模式（真实平台圆角方头像 + 右下状态角标 + 实时微进度 + 悬停编辑 + `+` 新建 Mate + 可选 `会话资料` 微卡，无线条/刻度）与窄屏/协作空间展开时的紧凑胶囊回退模式。
   - [src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx)：挂载居中阅读流容器、左右双轨、消息 `+ 记为待办`、`来自 xx:xx ↗` 跨 Mate 定位高亮、`引用` chip 回填，移除旧顶栏 `指派任务` / `唤醒` 按钮与 `WorkMateControls` / `ActiveWatchStrip`。
   - [src/web/styles/conversation.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/conversation.css) & [mobile/src/shell.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/mobile/src/shell.css)：明暗双主题、宽窄自适应断点与 390px 手机适配样式。
3. **Phase 3 · 全局极简视觉与结构重构**
   - [src/web/App.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/App.tsx)、[src/web/ThreadProjectBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/ThreadProjectBar.tsx)、[src/web/MateTabBar.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/MateTabBar.tsx)、[src/web/ProjectThreads.tsx](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/ProjectThreads.tsx)、[src/web/lib/i18n.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/lib/i18n.ts)、[src/web/styles/coss-theme.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/coss-theme.css)、[src/web/styles/conversation.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles/conversation.css)、[src/web/styles.css](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/src/web/styles.css)：严格按 §3.1–§3.5 执行双色阶统一、去线去框、单行顶栏合并、输入区成员下拉收口及冗余文案清理。
4. **Phase 4 · 测试、UI 真实截图验收与双端打包发布**
   - 新增测试：[tests/thread-todos-and-hud.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/thread-todos-and-hud.test.ts)（覆盖 CRUD、主/Mate 共享实时同步、Agent 工具调用、一页看板无 Tab、消息锚点跳转与高亮、引用带入输入框、无「转任务」按钮、手机端抽屉）。
   - 同步更新受旧 DOM 结构或旧文案影响的既有测试断言：
     - [tests/projects-and-sidebar.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/projects-and-sidebar.test.ts)
     - [tests/ui-e2e.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/ui-e2e.test.ts)
     - [tests/v3-discovery-and-boot.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/v3-discovery-and-boot.test.ts)
     - [tests/short-id-and-cross-thread.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/short-id-and-cross-thread.test.ts)
     - [tests/workmates.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/workmates.test.ts)
     - [tests/conversation-controls.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/tests/conversation-controls.test.ts)
     - [mobile/tests/workbench-ui.test.ts](file:///Users/duola/Desktop/Xduola/32%E5%8F%B7-Agent-Hub/mobile/tests/workbench-ui.test.ts)

### 4.2 上线前「8 条防偏验收铁律」
1. 展开状态看板绝无任何 Tab 栏，一屏同时看清「唤醒 + 任务 + 待办」；
2. 待办条目绝无「转任务」和场景限定动词（仅保留勾选、来源跳转、`引用`、删除）；
3. 顶部会话栏仅占 1 行（标题 + 短 ID + 末端目录名 + 分支全在同一行）；宽屏默认采用「双翼对称浮卡」：左翼「对话与 Mate（+ 可选会话资料）」浮卡与右翼「会话状态」浮卡对称漂浮于左右留白，零连接线条与刻度线，中间对话流居中限宽、互不遮挡；
4. 整个右侧主区（顶栏 + 左右双翼浮卡区 + 聊天区 + 输入区外底）在明/暗两种主题下呈同一背景色阶，与左侧项目边栏构成清晰 2 色阶；
5. 左侧边栏分组之间无横线、分组下无竖线、筛选 0 计数与空分组 0 均已隐藏；
6. 输入框下方只保留 1 个成员选择器，不再平铺 7 成员卡片墙；所有冗余提示句（副标题、承接提示、粘贴提示、Enter 提示、底栏同步废话）均已移除；
7. Playwright 对桌面（明/暗双主题，含宽屏三区、专注胶囊态、协作空间自适应折叠态）与手机 390px 进行真实渲染截图并逐图核验；
8. 根目录 `npm test` 与移动端 `npm test` 全部 0 失败、0 跳过。

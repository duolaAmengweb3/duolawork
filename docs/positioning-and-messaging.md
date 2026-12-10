# DuolaWork 定位与对外传播手册（v4.4.6）

> 本文沉淀 DuolaWork 在完成多宿主绑定直跑、动态主副驾零阻塞协作卡、官方预设管家（Preset Mates）、进程内 Playwright 内置浏览器、实时 ACP 进度流与安全引用转发后的**对外统一产品定位、差异化护城河、10 条单一痛点传播弹药与首发落地脚本**。能力边界以 [WorkMate 验收记录](./duolawork-workmate-enrichment-acceptance.md) 与 [4.4.6 收件箱看板验收记录](./duolawork-v4.4.6-inbox-dashboard-acceptance.md) 为准。

---

## 一、产品总定位与核心母题

### 1. 为什么要重写定位
模型推理本身已不再是唯一瓶颈；重度 AI 用户当下真正的崩溃点在于 **把多天、多文件、跨机器的项目塞进无状态聊天框**：
1. **现场散落**：文档改稿、工作目录、任务状态、外部连接器与密钥分散在几百轮聊天记录里，隔天回来、切个模型或换台电脑就断片；
2. **主线拥堵**：工具调用、重试和报错日志把主对话刷成瀑布，长任务一跑人只能干等或打断；而平铺十几个线程窗口又让人沦为复制上下文的监工。

因此，DuolaWork 的核心不是“把几个模型凑一桌聊天”，而是把两件事合二为一：
- **底层是项目全状态底座**：资料版本、任务因果状态、按宿主记忆的工作目录、Git Worktree 与 SHA-256 冲突保护、DuolaBase 连接器与 Vault 凭证，全部围绕项目收敛；
- **前台是动态主副驾（`Main ↔ WorkMate`）与预设管家（`Preset Mates`）**：执行噪音与并行试错留在副驾和子任务，主线只保留推进、结论和关键拍板；全局与项目级预设管家低打扰自动巡检，把可操作线索推上看板。

### 2. 对外标准文案（中英同步）

| 场景 | 中文标准表达 | English Standard Copy |
| :--- | :--- | :--- |
| **一句话产品定义** | **The Stateful Multi-Agent Workspace**（对外统一使用英文定位，不附带中文 Slogan） | **The Stateful Multi-Agent Workspace** (Full Project State × Main/WorkMate Co-Pilot × Preset Mates × Cross-Host BYOS) |
| **首屏主标题** | 把多 AI 干真活，从「乱成一团的聊天记录」变成「接得住、不刷屏的项目工作台」。 | Turn chaotic multi-AI chat logs into one stateful project desk. |
| **首屏副标题** | 接入你已有的 Codex、Claude Code、Gemini 等官方订阅（本机与远端 VPS），把资料版本、任务状态、目录现场、预设管家看板、内置 Playwright 浏览器与零明文 Vault 凭证收进同一个项目空间；执行过程交给副驾（WorkMate），主线只留进度、结论和拍板。 | Bring your existing Codex, Claude Code, and Gemini subscriptions across your Mac and remote VPS—keep specs, file versions, task states, host-bound folders, Preset Mate dashboards, in-process Playwright browser, and zero-plaintext Vault secrets in one project space, while WorkMate absorbs execution noise so your main thread stays clear for decisions. |
| **GitHub About 简介** | DuolaWork — The Stateful Multi-Agent Workspace：自带 Codex、Claude 与 Gemini 订阅打通本机与 VPS，把资料、任务、预设管家与 Vault 凭证收进同一项目现场，用 WorkMate 隔离过程噪音、保持主线清晰。 | `DuolaWork — Stateful Multi-Agent Workspace. Bring your Codex, Claude & Gemini subscriptions across Mac & VPS: full project state (docs, tasks, Vault), Preset Mates & Playwright browser, with WorkMate keeping your main thread clear.` |

### 3. 三条结构性差异（为什么与 2026 主流竞品不在同一平面竞争）

| 对标阵营 | 它们的常见做法与盲区 | DuolaWork 的结构性反面 |
| :--- | :--- | :--- |
| **单厂桌面助手**（Claude Cowork / Codex App） | 单厂订阅容易撞 5 小时或周限流墙；所有状态被吞进单一聊天流，长任务一跑就堵 | **不押注单厂 + 项目状态不沉没**：自带多订阅（BYOS）撞限流可带增量上下文无缝接棒；资料/任务/版本独立于对话流存在 |
| **纯代码多线程控制台**（Cursor / Conductor / Superset / T3 Code） | 平铺十几个线程导致窗口爆炸、人成监工；缺少跨项目个人后台管家与零锁协作卡 | **动态主副驾 + 预设管家 + SHA-256 防撞**：同项目内通过零阻塞协作卡主副协同；绑定目录直接执行，结合 Git Worktree 与 SHA-256 冲突分支保留双方完整内容 |
| **大厂生态工作台 / 云沙盒 / 极客框架**（WorkBuddy / 豆包工作 / Manus / OpenClaw） | 要么绑定企微/飞书与积分抽税，要么云端黑盒难托付本地文件与密钥，要么配置与记忆维护成本极高 | **本地可控 + 零明文凭证 + 内置 Playwright 浏览器**：不收积分税；DuolaBase + Vault 隔离明文密码；零端口进程内 Playwright 兼顾 AI 快照与人机边界，关窗后台照跑、手机可拍板 |

---

## 二、10 个不同角度「单一痛点打穿」传播弹药库

> **使用规则**：以下 10 条每一条都是**独立单发弹药**。每一条推文、短片或案例帖**严格只打其中 1 个痛点**，对应镜头也只证明那 1 件事，绝不混搭拼盘。

| # | 切入角度 | 打穿的单一痛点 | 中文一句话标题 | English Hook | 唯一对应的 20–30 秒演示镜头（不串台） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | **主线降噪** *(主副驾核心)* | AI 一跑复杂任务，工具调用、报错与重试把主对话刷成瀑布，真正结果被淹死 | **过程留给副驾，主线只留结论和拍板。** | **Keep the noise in the co-pilot. Keep your main thread for decisions.** | 左右同任务分屏对照：左侧单窗口狂滚过程日志，右侧在 DuolaWork 中把多步执行留在 WorkMate/子任务，主会话只留下派单记录、待确认卡片和最终结论。 |
| **2** | **不断流协作** *(动态主副驾)* | 主 AI 正在跑长任务，突然想到改需求，只能干等或硬打断重来 | **主线继续跑，你在副驾把下一步定好。** | **Your main agent keeps shipping while you plan the next move beside it.** | 主会话持续运行不中断，右侧直接打开 WorkMate 讨论修改方案；聊定后一键送回主线（自动排队或运行时插话衔接），全程零打断重跑。 |
| **3** | **项目全状态接力** *(隔天不翻楼)* | 昨天干一半的项目，今天打开得往上翻半天聊天记录才能接回上下文 | **别再翻聊天找现场，打开项目就知道下一步干什么。** | **Stop scrolling chat history to recover context—reopen the project and pick right up.** | 打开昨天做了一半的项目：不翻历史对话，一屏展示右侧未完成/待处理任务、当前交付版资料与工作目录现场，点击立刻从下一步继续。 |
| **4** | **任务关系清晰** *(派出去不失踪)* | 同时让 AI 办几件事，过会儿分不清哪条还在跑、哪个卡在等你确认、产物在哪 | **每一笔派出去的活，谁在干、卡在哪、出了哪版文件，一目了然。** | **See who owns every task, where it stopped, and which file it shipped.** | 从主会话点开一条派单记录，直接进入对应任务与产物详情：明确展示负责人、明确区分「已完成 / 尚未完成 / 等你处理」的状态、以及绑定的版本文件。 |
| **5** | **自带订阅防限流** *(多模型零加价)* | 单厂订阅频繁撞周限额/配额缩水；切按量 API 或平台积分烧钱肉疼 | **用你已经买过的 AI 一起干活，撞限流直接换人接棒，不交第二份钱。** | **Use the AI subscriptions you already pay for—swap owners mid-project when limits hit.** | 同一项目里用 Gemini 梳理方案，切 Codex 接手写实现，模拟碰撞配额后无缝换回另一成员，展示有界增量交接和本机已启用订阅列表（零积分抽成）。 |
| **6** | **官方预设管家（Preset Mates）** *(后台常驻低打扰巡检)* | 多邮箱与项目文件杂乱难盯，但又不想开着轮询机器人刷屏或静默隐瞒错误 | **全局与项目预设管家低打扰巡检，只把可拍板的线索推上看板。** | **Quiet Preset Mates for inbox & repo hygiene—problems stay honest in one `!` panel.** | 打开 `Inbox Signal` 全局看板：复用已有 Gmail / 163 邮箱连接展示重要邮件/订阅/账单线索，部分账号异常收口至右上角一个「！」且保留已读取结果。 |
| **7** | **本机 + VPS 跨机一体与直跑防撞** *(一人公司/重度玩家)* | 本机 Mac 与云端 VPS 路径账号串台；多端改稿怕静默覆写 | **Mac 和 VPS 放进同一项目直跑目录，SHA-256 冲突分支保底不覆写。** | **One project across Mac and VPS—direct bound folders with SHA-256 conflict safety.** | 同一会话顶部切换成员自动恢复对应宿主的绑定目录与原生会话；代码用 Git Worktree，文件与文档改稿触发 SHA-256 冲突时保留完整双方版本可对比合并。 |
| **8** | **零明文凭证与 Playwright 内置浏览器** *(安全托付真业务)* | 想让 AI 查数据、跑网页流程，却不敢交明文密钥或暴露本机 Chrome 调试端口 | **零端口 Playwright 浏览器 + Vault 代理，让 AI 干活但不碰明文密钥。** | **Zero-port in-process Playwright browser + Vault proxy—AI acts without plaintext keys.** | 右侧栏内置 Playwright 浏览器用 AI 快照与 OAuth 弹窗完成页面操作（遇验证码交回人工），并经 DuolaBase Vault 代理拉取数据写入交付物，全程无明文密钥与调试端口暴露。 |
| **9** | **零阻塞协作卡与跨模型复核** *(摆脱人工监工)* | 主线与副驾来回传话靠复制，长文档或图片转发还老被截断或误发 | **零阻塞共享协作卡 + 安全引用转发，异构模型随时对着真实产物复核。** | **Zero-blocking Collaboration Briefs & safe quote forwarding—another model checks real files.** | 主线与多 Mate 共享目标/约束与差异摘要；点消息下方转发把超长正文与图片暂存进目标输入框由人把关，产品变化后旧验收自动标黄提醒复核。 |
| **10** | **离桌不断线 + 手机拍板** *(异步连续性)* | 电脑一关窗口长任务就断；人在外面，一个确认卡住整条任务几小时 | **关掉桌面窗口后台照跑，出门在手机上点一下继续推进。** | **Close your laptop window without killing the run—approve blockers from your phone.** | 桌面端发起任务后直接关闭应用窗口（后台守护继续运行），切到手机端收到待确认卡片，预览产出草稿后点击拍板批准，任务继续推进完成。 |

---

## 三、首发 3 支独立内容落地包（即刻可用）

### 首发内容 1：主线降噪（单打 `#1`）

- **目标受众**：所有被冗长工具日志、重试信息淹没过主对话的重度 AI 使用者。
- **核心验证动作**：同一个多步骤真实任务（例如：读取杂乱本地资料 → 写脚本清洗数据 → 生成汇总文档与校验）用“单聊天窗口”与“DuolaWork 主副驾”各完整跑一遍，实拍结束后**按实际录屏逐条统计**：
  - 单窗口模式主对话新增的文本屏数 / 过程消息条数：`X` 屏 / `Y` 条；
  - DuolaWork 主会话实际需要人阅读的节点消息条数：`Z` 条；
  - **严格按实测结果写出对比（例：“同一任务，单窗口刷了 12 屏日志，主副驾模式下主线只看 3 条节点”），严禁预先编造或虚标百分比（如未实测“90%”则绝不写入文案）。**

#### 30 秒分屏实拍分镜
1. **0–5 秒（痛点开场）**：画面左右分屏。左边普通单窗口里工具日志与报错飞速滚动，用户不断往下拉找结果；字幕：`同样让 AI 跑完 5 步调研+表格任务，你到底得看多少行废话？`
2. **5–18 秒（机制对照）**：右边切到 DuolaWork，派单后大量读取、重试与脚本输出落在右侧 WorkMate / 子任务轨迹内；主会话只出现简洁的派单卡片、一次关键确认和最终交付摘要；字幕：`过程全部留在副驾现场，主线不刷屏。`
3. **18–26 秒（数据定格）**：定格在任务完结瞬间，屏幕角落标出本次实测统计的真实数字（`单窗口 X 屏过程消息 vs DuolaWork 主线 Z 条关键节点`）。
4. **26–30 秒（收口记忆点）**：大字定格：`过程留给副驾，主线只留结论和拍板。—— DuolaWork`

#### 可直接发社媒的正文模板

**中文（即刻 / 小红书 / 朋友圈）**
> 很多人用 AI 干复杂活累，不是 AI 不聪明，是**过程日志把对话炸废了**。
> 跑一个调研 + 清洗表格 + 写报告的任务，AI 调工具、报错、重跑，主窗口能刷出十几屏废话，最后你都找不到哪句是真结论。
> 我把同一件事按实测跑了一遍对比：过程交给 **DuolaWork** 的副驾（WorkMate）和子任务去消化，主会话只收进进度卡、拍板确认和最终交付，一共只需要看 `[实测 Z]` 条消息（对照组单窗口刷了 `[实测 X]` 屏）。
> **过程留给副驾，主线只留结论和拍板。** 项目源码与桌面版可自取：`<GitHub 链接>`

**English（X / Twitter Thread 1/N）**
> Most AI workspaces fail on multi-step work for one simple reason: **execution logs drown out your actual decisions.**
>
> I ran the exact same multi-step research + CSV task twice—once in a normal chat thread, once in **DuolaWork** using a main thread + WorkMate co-pilot.
>
> In the single chat, you scroll past `[X]` screens of tool noise just to find what changed. With WorkMate isolating the grind, the main thread stays down to `[Z]` milestone updates and sign-offs.
>
> **Keep the noise in the co-pilot. Keep your main thread for decisions.**
> Watch the 30s side-by-side clip ↓

---

### 首发内容 2：主线长执行，副驾不断流定下一步（单打 `#2`）

- **目标受众**：经常在 AI 跑 5–15 分钟长任务时被迫“罚坐干等”或不敢改需求的开发者与产品经理。
- **30 秒实拍分镜**：
  1. **0–6 秒**：展示主会话正在持续执行代码重构 / 长报告生成，状态条正常推进，不暂停。字幕：`主 AI 还要跑 8 分钟，但你突然想改一个关键方案。`
  2. **6–20 秒**：不按停止按钮。鼠标点开独立 WorkMate，与另一个成员快速敲定变更边界，生成简洁决定，点击推回主线（展示自动排队或运行时平滑插话）。
  3. **20–30 秒**：主会话拿到新决定平滑衔接下一步，既没丢掉前面 5 分钟算力，也不用人守在屏幕前干等。大字收尾：`主线继续跑，你在副驾把下一步定好。`

**English（X / Hacker News Show & Tell Draft）**
> Why do parallel agent UIs still force a terrible tradeoff? Either you interrupt a 10-minute run when a requirement changes, or you open a disconnected new tab and re-explain the whole project.
>
> In **DuolaWork**, your main agent keeps running while you open a separate **WorkMate** in the *same* project space (shared files, shared specs, separate conversation turn). Work out the change with a second model, then push the decision back onto the running main thread cleanly.
>
> Same project state. Two active brains. Zero lost momentum.

---

### 首发内容 3：按人群分流（每篇只打单一角度）

#### A 路线 · 面向海外 Prosumer / 独立开发者（X / Reddit）
- **单篇聚焦 `#5（BYOS 破单厂限流）`**：
  - Hook：`Tired of hitting 5-hour or weekly caps mid-task on one subscription? Bring your Codex, Claude Code & Gemini CLIs into one project desk—swap the active owner mid-thread with bounded handoffs and keep the exact same workspace.`
  - 镜头只拍：同一项目下从已撞限流/瓶颈的成员切换到另一本机成员，顶部文件与右侧协作空间原封不动，立刻接续完成剩余工作。
- **单篇聚焦 `#8（零端口 Playwright 内置浏览器 + Vault 凭证隔离）`**：
  - Hook：`Most agent browsers either hijack your personal Chrome or open a local debug port. DuolaWork embeds playwright-core in-process inside the sidecar preview pane—ARIA snapshots, OAuth popups, and explicit human handoff when CAPTCHAs appear.`
  - 镜头只拍：右侧栏 Playwright 浏览器抓取页面或走 OAuth 弹窗，遇到登录/验证码交还人工接管，同时全程不暴露 `--remote-debugging-port`。

#### B 路线 · 面向国内超级个体 / 一人公司（即刻 / 小红书 / B 站）
- **单篇聚焦 `#3（全状态接力，明天不翻聊天）`**：
  - 标题：**用 AI 干跨天项目最崩溃的不是它写错，是第二天回来你得往上滑 5 分钟聊天记录才找得回现场。**
  - 镜头只拍：直接打开一个隔夜项目，右栏清楚列着「未完成 / 等你处理」的任务卡、各版本交付物与绑定目录，点开直接开干，零翻楼。
- **单篇聚焦 `#10（关窗照跑 + 手机拍板）`**：
  - 标题：**让 AI 跑长任务时人终于不用守在电脑前了：关掉窗口后台照跑，卡住确认时手机点一下就过。**
  - 镜头只拍：电脑发起任务并关掉桌面窗 → 切手机竖屏界面预览产出并点击确认 → 任务继续完成。

---

## 四、传播纪律红线

1. **总定位与单条传播分离**：GitHub 首页 / 官网首屏讲清 **“全状态项目工作台 × 动态主副驾”** 的完整结构；日常社媒与短视频**一条只打 1 个具体痛点**。
2. **镜头与标题严格一对一**：写「主线降噪」的文案绝不塞「连接器/手机端」镜头进去凑数；写「跨机」就只证明 Mac ↔ VPS 各自记目录不串台。
3. **只讲可验证事实**：禁止先写死“降噪 90%”或无证据的倍率数字；每条公开能力陈述需可在 [4.2.1 验收记录](./v4.2.1-acceptance.md)、[WorkMate 验收记录](./duolawork-workmate-enrichment-acceptance.md)、[4.4.6 验收记录](./duolawork-v4.4.6-inbox-dashboard-acceptance.md) 或实拍录屏中直接复现。
4. **隐私脱敏**：所有对外截图、录屏与示例文案，严禁露出本机用户名路径、个人业务项目名、真实服务器地址或任何密钥信息。


## 2026-12-08 公开素材的实机口径

- 4.2.1 主线与 Mate 为独立会话，通过标签或宽屏侧栏切换；当前界面不是同时显示两路完整聊天记录的双聊天窗。录屏中的分屏是剪辑中的对照，非产品双聊天窗。
- 首次公开演示使用同一份 18 行虚构 CSV，原生 Codex 的 `gpt-6.1-sol / high` 配置。单会话主线 6 项操作；主线 + WorkMate 中主线 2 项、副驾 5 项，总计 7 项。说明执行细节的位置变化，不宣传总调用减少或节省费用。
- 真实输出、完整统计口径与限制见 [演示证据](launch/demo-evidence.md)。发布用文件见 [首发文案](launch/social-posts.md)。

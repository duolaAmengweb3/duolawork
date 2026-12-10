<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/duolawork-horizontal-on-dark.svg">
    <img src="docs/assets/brand/duolawork-horizontal-badge.svg" alt="DuolaWork" width="420">
  </picture>
</p>

<h3 align="center">DuolaWork —— 有状态的多 AI 项目工作台（Stateful Multi-Agent Workspace）</h3>

<p align="center">把多 AI 干真活，从「乱成一团的聊天记录」变成「接得住、不刷屏的项目工作台」。接入你已有的 Codex、Claude Code、Gemini 等官方订阅（本机与远端 VPS），把资料版本、任务状态、目录现场、连接器与零明文 Vault 凭证收进同一个项目空间；执行过程交给副驾（WorkMate），主线只留进度、结论和拍板。</p>

<p align="center">
  <a href="https://github.com/duolaAmengweb3/duolawork/actions/workflows/ci.yml"><img src="https://github.com/duolaAmengweb3/duolawork/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Version-v4.4.6-06194A?labelColor=FDD628" alt="Version v4.4.6"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Source--Available-FDD628?labelColor=06194A" alt="DuolaWork Source-Available License 1.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-24%2B-06194A" alt="Node.js 24+"></a>
  <a href="https://duolaamengweb3.github.io/duolawork/">官网</a> ·
  <a href="https://github.com/duolaAmengweb3/duolawork/releases">下载安装包</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="docs/duolawork-workmate-enrichment-acceptance.md">WorkMate 验收</a> ·
  <a href="docs/duolawork-v4.4.6-inbox-dashboard-acceptance.md">4.4.6 验收</a> ·
  <a href="https://github.com/duolaAmengweb3/duolawork/issues">反馈问题</a> ·
  <a href="#开始使用">开始使用</a> ·
  <a href="#为什么选择-duolawork">为什么选择 DuolaWork</a> ·
  <a href="#许可证">许可证</a>
</p>

<p align="center">
  <img src="docs/assets/duolawork-4.2-workbench-zh.png" alt="DuolaWork 中文三栏工作台界面：左侧会话与 WorkMate 树、中间主会话协同、右侧协作空间" width="100%">
</p>

<p align="center"><sub>DuolaWork 中英双语工作台（左下角 <code>EN / 中</code> 一键切换并持久化）。主线聚焦决策与结论，副驾与预设管家承接执行与巡检，右侧实时聚合资料、任务与工作区状态。</sub></p>

[看 30 秒真实记录演示](https://duolaamengweb3.github.io/duolawork/#demo) · [输入与统计口径](docs/launch/demo-evidence.md)

## 为什么选择 DuolaWork

聊天框是为「1 个人和 1 个 AI 聊 5 分钟」设计的；当真实项目横跨多天调研、改稿、写代码、跨机执行与周期巡检时，无状态对话必然在两处崩掉：

1. **现场散落**：文档改稿、目录路径、任务进展与外部密钥散落在数百轮对话里，隔天回来、切换模型或换台机器立刻断片；
2. **主线拥堵**：工具调用与报错日志把屏幕刷成瀑布，长任务一跑就只能干等或打断；而平铺十几个线程又沦为在窗口间复制上下文的监工。

DuolaWork 围绕 **项目全状态底座 × 动态主副驾（Main ↔ WorkMate）× 官方预设管家 × 自带订阅跨机算力（BYOS）** 构建：不收平台积分税，不把项目资产吞进聊天流。

| 能力维度 | Claude Cowork / Codex App | Cursor / Conductor / Superset / T3 Code | WorkBuddy / 豆包工作 / Manus | OpenClaw | **DuolaWork** |
| --- | --- | --- | --- | --- | --- |
| **注意力与协作形态** | 单对话刷屏，任务跑起易阻塞 | 多线程平铺，易窗口爆炸、上下文割裂 | 单聊天流或黑盒后台任务 | 偏消息流/脚本运维 | **✅ 动态主副驾（WorkMate）+ 共享协作卡：过程留副驾，主线留决策与拍板，主副角色可互换** |
| **常驻预设管家** | 缺统一跨项目与个人后台管家 | 聚焦单仓库编辑器工作流 | 绑定特定生态或黑盒托管 | 需手写脚本与人工盯盘 | **✅ 官方预设管家：全局收件箱信号 / 知识库管家 + 项目级代码卫士，异常统一收口至「！」提示** |
| **项目状态与并发防撞** | 聊天流为主，产物版本与任务状态分散 | 聚焦代码分支与 Diff | 偏云端/生态绑定，缺少本地可控资产台账 | 跨会话易失忆，需手动拼记忆文件 | **✅ 资料、多标签阅读器、任务状态、绑定目录直跑、Git Worktree 与 SHA-256 冲突防撞** |
| **算力与跨机（BYOS）** | 单厂订阅，易撞周/时限流墙 | 多 CLI，但大多偏本机代码仓 | 平台积分或 API 按量计费 / 生态锁定 | 需自行维护配置与插件 | **✅ 自带官方订阅零积分税；同一项目支持 Mac 本机 + 云端 VPS 混编，按宿主各自记住目录与账号** |
| **外部连接器与密钥治理** | 厂商内置生态为主 | 侧重开发工具/MCP | 绑定企微/飞书或云端托管 | 配置文件与插件权限易失控 | **✅ DuolaBase 统一连接器 + Vault 凭证代理（Agent 办事但永不触碰明文密钥）** |
| **Playwright 内置浏览器与研发面** | 缺完整本地研发面或移动端协同 | 偏桌面开发端 | 手机端能力取决于大厂 IM | 依赖第三方聊天工具 | **✅ 零端口进程内 Playwright 浏览器、PTY 终端、iOS/Android 模拟器、Git/PR/CI + 独立后台与手机拍板** |

## 三大核心工作流

### 1. 动态主副驾（Main ↔ WorkMate）与官方预设管家：过程留副驾，主线留决策
主会话保持干净，重执行、试错与长任务交给副驾（WorkMate）或独立子任务。**零阻塞协作卡**把项目目标、约束、取舍与交付清单实时同步给主线与多路 Mate，职责反转直接更新标注、不重建不断流；主线运行期间无需干等或硬生生打断，可在并排副驾继续讨论并用一句推进回主线。开启**官方预设管家（Preset Mates）**后，全局助手（如复用已存 Gmail / 163 邮箱连接的 `收件箱信号` 看板与 `知识库管家`）与项目助手（`代码卫士`）在后台低打扰巡检，问题统一收敛到右上角一个「！」入口且保留已有结果。每条消息下方默认提供快捷**复制、引用与安全转发**（浮层不裁切，把超长正文与跨会话图片附件暂存进目标输入框，由人补充后再发），配合 **ACP 实时进度播报流**，过程清晰不刷屏。

### 2. 全状态项目空间：资料、任务、绑定目录与凭证全部接住
右侧协作空间聚合「资料 / 任务 / 资源」，项目资产不沉没在聊天楼层里。任务状态严格区分 **「本轮已交付 / 尚未完成 / 等你处理」**，绝不用进度说明冒充完成；绑定与共享工作区直接面向真实项目目录运行（不再自动拷贝整目录），同时通过 **Git Worktree** 与 **SHA-256 并发校验**在 WorkMate 写入和协作空间改稿冲突时完整保留双方版本供对照合并；本机 Mac 与云端 VPS 按宿主与账号各自记忆工作目录和原生会话，切换负责人互不覆盖；DuolaBase 统一管理外部连接器与零明文 Vault 凭证。多标签独立阅读器集中审阅各类交付物并保存修订版本：

<p align="center">
  <img src="docs/assets/duolawork-4.2-reader.png" alt="DuolaWork 多标签独立阅读器（护眼纸张主题）：支持目录大纲、Markdown 表格、代码语法高亮与多格式标签页" width="100%">
</p>

<p align="center"><sub>多标签独立阅读器：支持浅色 / 护眼 / 深色纸张主题、自动提取目录大纲、分屏/编辑模式、修订版本历史、冲突完整保留对比合并与全格式（Markdown / CSV / JSON / 代码 / 图片 / PDF）预览。</sub></p>

### 3. 进程内 Playwright 浏览器、研发工作面与手机端无缝拍板
同一个工作台内置升级版 **Playwright 进程内预览浏览器**（嵌于 Electron `WebContentsView`、零开放调试端口、支持 AI ARIA 页面快照、OAuth 弹窗标签、自愈动作队列与人机验证交接边界）、真实 `node-pty` 交互终端（原始输出不污染对话流）、聊天内联音视频与本地文件芯片、iOS / Android 模拟器截图与操控、Git 暂存/提交/PR/CI 状态关注，以及基于 SQLite FTS5 的跨线程毫秒级检索；独立后台守护支持关闭桌面窗口继续跑任务，出门在手机端（Android / Web）也能实时查看进度、预览产物并处理待拍板审批。

## 核心工程能力（v4.4.6）

- **Local-First 开箱即用与分层设置（零登录墙）**：安装打开 `DuolaWork.app` 或源码启动默认直进本机 SQLite 工作台，提供卡片化设置页、低打扰提示音与音量预设，并按需开启自建云端控制面与移动中继。
- **零阻塞 WorkMate 协作卡与预设管家**：主线与多 Mate 共享目标/约束/差异复核（含产物变更标黄提醒），并支持全局常驻（`Inbox Signal`、`KB & File Hygiene`）与项目级（`Code Guard`）预设管家。
- **进程内 Playwright 内置浏览器**：通过零 TCP 端口传输将 `playwright-core` 接入 Electron `WebContentsView`，兼顾 AI ARIA 快照、OAuth 弹窗、代理与隐私/验证码人工接管边界。
- **3 分钟只读 BYOS 发现与 ACP 实时进度流**：只读扫描本机已登录的 `codex`、`claude` 与 `gemini` / `agy`（绝不修改原有 CLI 配置），流式播报实时进度，支持跨会话完整长引用与图片附件转发暂存。
- **跨宿主绑定目录直跑与 SHA-256 防撞**：工作区与原生会话按 `(宿主机, 目录)` 隔离保存；共享与本地绑定目录直接在项目路径运行，配合 Git Worktree 与 SHA-256 冲突分支保留并发改动。
- **独立后台、连接器与 Vault 凭证代理**：调度器、移动中继与排空升级在关闭桌面窗口后继续运行；回合级权限沙盒确保执行成员永不触碰明文密码或密钥。
- **跨平台协同与按需性能门禁**：提供 [mobile](mobile)（Capacitor Android / iOS 手机端协同壳，支持覆盖升级与免登恢复）、[deploy](deploy) 自托管部署与 SQLite 热备脚本，并通过构建期前端首屏与分包体积门禁保持轻快响应。

<details>
<summary>架构与交付流程图（矢量 SVG / PNG）</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture/duolawork-architecture-dark.svg">
    <img src="docs/assets/architecture/duolawork-architecture-light.svg" alt="DuolaWork 系统拓扑" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture/duolawork-workflow-dark.svg">
    <img src="docs/assets/architecture/duolawork-workflow-light.svg" alt="DuolaWork 交付流程" width="100%">
  </picture>
</p>

</details>

<details>
<summary>仓库目录结构（1.x 历史源码已归档至 tag <code>archive/v1-legacy</code>）</summary>

```text
src/
  server/          HTTP/SSE 控制面、WorkMate 协作卡与差异复核、预设管家、多宿主工作区租约、任务状态机、调度器、FTS5 检索、开发工具
  server/drivers/  Codex app-server、Claude CLI、ACP stdio、Remote Node、Webhook、桥接与远端巡检驱动
  node-runner/     跨机外连执行节点（持久化 outbox 重放、跨账号探测与启动、可控桌面伴生保活）
  relay/           公网安全中继与移动/远程会话路由
  shared/          进度状态解析、文件格式识别、共享类型定义
  web/             React + Coss UI 三栏工作台、WorkMate 并排面板、协作空间、多标签阅读器、终端/预览与双语 i18n
mobile/            Capacitor Android / iOS 手机端协同壳（项目状态、审批拍板与产物预览）
desktop/           Electron 独立后台守护桥、隔离预览窗口与 macOS entitlements
deploy/            systemd 服务配置（含 Node 24 sqlite WAL 热备）与 Nginx 反代示例
scripts/           构建、前端体积门禁检查、macOS `.app` / `.dmg` 打包、Android 发布与本机激活脚本
tests/             自动化单元测试、状态机审计与 Playwright 浏览器端到端回归
.github/workflows/ GitHub Actions CI（ubuntu-latest + macos-latest）与 macOS DMG 构建工作流
docs/              v4.x 架构与验收文档、定位与传播手册、桌面截图与架构流程图
```

</details>

## 开始使用

需要 **Node.js 24+**、**npm**，以及至少一个你已有的 Agent CLI 或订阅（`codex`、`claude`、`gemini` 等）；桌面打包验证当前以 macOS 为主。

### Local-First 快速启动

```sh
git clone https://github.com/duolaAmengweb3/duolawork.git
cd duolawork
npm ci
npm run build
npm run desktop
```

1. **免登录直接进工作台**：桌面端默认启动本机工作区；
2. **发现本机 Agent**：点击引导里的「发现本机 Agent」，扫描并一键启用你已装好的 Codex / Claude Code / Gemini CLI；
3. **开始协作交付**：选择首屏场景卡或绑定本地目录，在多标签阅读器里定稿，或把复杂/周期工作交给 WorkMate 与负责人协同推进。

<details>
<summary>可选：打包 <code>DuolaWork.app</code> / <code>.dmg</code>（支持 Developer ID 签名与公证）或配对节点</summary>

```sh
# 构建 macOS 应用包（dist/mac/DuolaWork.app）与压缩 DMG 安装包（dist/mac/DuolaWork-<version>-<arch>.dmg）
npm run package:mac
npm run package:dmg

# 如需 Developer ID 正式签名与 Apple 公证（可选）
DUOLAWORK_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" npm run package:mac
DUOLAWORK_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
  DUOLAWORK_NOTARY_PROFILE=duolawork-notary npm run package:dmg

# 将本机或 Linux VPS 作为执行节点接入自建云端控制面
node dist/node-runner/index.mjs pair --server https://你的云端域名 --code <配对码> --kind local
node dist/node-runner/index.mjs
```

</details>

### 选择 VPS 工作目录

在 VPS 的节点配置中开启 `allowWorkspaceBrowse`，并在 `allowedWorkspaceRoots` 填写项目根目录的绝对路径。节点空闲后重启执行进程。节点进程与所选 Agent 的执行账号都需要能访问项目目录。回到原会话顶部的「选择工作目录」，即可绑定 VPS 上的项目。

### 从旧版 Antigravity 桥接迁移

使用同一个系统账号安装并验证 ACP 执行节点后，执行 `node dist/node-runner/index.mjs retire-legacy-hooks` 预览遗留 Hook。确认旧桥接已经停用，再加 `--apply` 清除 DuolaWork 安装的 Hook。执行节点会私下备份原配置，保留其余 Hook 和自定义技能。发现遗留 Hook 时，执行节点会在启动日志里提示迁移。

### WorkMate 远端检查与验收

对已接入的 Antigravity 原生桥接成员，在其 Mate 中打开「远端唤醒设置」，填写运行 DuolaWork 服务的机器上可免交互连接的 SSH 主机别名，以及已登录的远端 `agy` 绝对路径。执行端须支持流式 JSON 和严格工具权限。旧版 `remote-observers.json` 的设置会在启动时迁移。运行中的 DuolaWork 服务负责调度，远端收到与该次检查或验收相关的证据副本。

## 当前边界

- **部署形态**：面向个人与自建单工作区团队（单节点 `node:sqlite` + 本地文件目录），当前不宣称多租户 SaaS 集群。
- **多端覆盖范围**：桌面打包（`DuolaWork.app` / `.dmg`）与 Electron 测试主要在 macOS 验证；`node-runner` 支持 macOS 与 Linux；Android 客户端支持签名发布与覆盖升级，iOS 仅对齐版本元数据，尚未完成真机签名发布验收。GitHub Releases 当前公开托管已验收的 `v4.2.1` 安装包，源码 `main` 分支已推进至 `v4.4.6`（新版本安装包将在打包验收后单独发布）。
- **原生运行时依赖**：实际产出质量、登录有效性、速率限制与工具沙盒仍取决于底层各官方 CLI 与连接器账号授权。
- **结果审阅**：版本保护、Git Worktree 隔离、SHA-256 冲突保留、有界交接与回执核验帮助你核对过程与输入，重要代码和对外内容仍须人工最终把关。

## 开发与回归验证

```sh
npm run typecheck
npm run build
npm test
```

## 许可证

本项目采用 **[DuolaWork Source-Available License 1.0](LICENSE)**，属于带使用条件的源码可用许可。

| 场景 | 授权方式 |
| --- | --- |
| 个人使用；企业内部自用、修改和自建，包括内部生产部署 | 免费，不按人数、收入、实例数或部署规模收费。 |
| 内部使用 Agent 为客户制作报告、内容或其他独立业务成果 | 允许；交付这些成果本身不等于向客户提供 DuolaWork 软件服务。 |
| 对外转售、套壳分发、提供托管 / SaaS，或通过 API 向外提供软件功能 | 需要另行取得书面商业授权；改名或免费提供不自动成为内部使用。 |
| 非商业源码评审、研究和贡献补丁 | 可按 LICENSE 第 4 条共享源码 fork 和补丁。 |

它不是 MIT、ELv2、BSL 或 OSI 认可的开源许可，也没有约定未来自动转为开源。现有文件的权利以许可证为准；第三方组件、素材和原平台服务继续适用各自条款，已有效授予的旧版本许可不被追溯撤销。

商业授权与合作请通过 [项目 Issue](https://github.com/duolaAmengweb3/duolawork/issues) 或 [@hunterweb303](https://x.com/hunterweb303) 联系维护者。

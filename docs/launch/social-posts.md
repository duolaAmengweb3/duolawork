# 首发文案与素材

## 即刻 / 中文短帖

AI 干活时，主线里一定要塞满执行细节吗？

我用同一份 18 行 CSV，真实跑了两次渠道预算复盘：一次在单会话里做完，一次交给 DuolaWork 的 WorkMate。

这次单会话主线记录了 6 项操作；用 WorkMate 后，主线记录了 2 项，另有 5 项留在副驾。两边产物都独立重算通过，合计同为 19,150 元投放、70,600 元收入、1,136 单。

想解决的是：你在主线定目标、看结果，具体执行有自己的会话；文件和文档还在同一个项目里。

这是一次真实工作流演示，不是省 Token 或提速基准。录屏、输入和完整统计都公开了。

演示与下载：https://duolaamengweb3.github.io/duolawork/#demo

附：`docs/assets/demo/main-workmate-demo.mp4`。封面用 `docs/assets/duolawork-social-preview.png`。

## X · English

I ran the same 18-row CSV task twice in DuolaWork: once in a single thread, once with Main + WorkMate.

Single-thread: 6 tool records in the main conversation.
Main + WorkMate: 2 in Main, 5 in the co-pilot. Both outputs passed an independent recomputation.

Execution gets its own conversation; decisions and reviewed deliverables come back to Main. Same project, traceable handoffs.

A real workflow demo, not a token-savings or speed benchmark. Clip + data: https://duolaamengweb3.github.io/duolawork/?lang=en#demo

Use this as one long post only if the account supports it; otherwise split after the second paragraph into a thread. Do not silently truncate the limits.

## 小红书 / B 站短视频

标题：让 AI 干活之后，我终于能看清主线了

正文：同一份虚构 CSV，真实跑两次。一次所有过程留在主线，一次把执行交给 WorkMate，再把结果和文档交回来。数据、产物、统计口径公开；本次展示会话分工，不声称省 Token 或固定提升比例。

配 30 秒 MP4，保留片尾官网地址；封面使用新版分享图。

## v4.4.6 升级版社媒短帖包（未发送草稿）

### 即刻 / 小红书 / 朋友圈 · 中文短帖

多 AI 干活最怕两件事：过程日志把主线炸满，换个模型或隔天回来又得翻聊天找现场。

最近把 **DuolaWork** 一口气迭代到了 `v4.4.6`（源码主干）：
- **零阻塞 WorkMate 协作卡**：主线和副驾实时共享目标、约束与文件差异复核，谁主谁副随时互换，不锁死也不打断长任务；
- **官方预设管家（Preset Mates）**：邮箱信号、知识库卫生、代码卫士在后台低打扰巡检，异常收口进右上角一个「！」，只推需要你拍板的结果；
- **零端口进程内 Playwright 浏览器**：直接嵌在右侧栏，AI 快照 + OAuth 弹窗 + 验证码人工交接，不抢你的日常 Chrome；
- **安全转发与 ACP 实时进度流**：每条消息自带复制/引用/转发，超长正文和跨会话图片直接放进目标输入框由你确认后再发。

自带你已经付费的 Codex / Claude Code / Gemini 订阅，零积分税，本机 + VPS 都能接。
源码与官网：https://duolaamengweb3.github.io/duolawork/

### X · English Draft

We kept pushing DuolaWork forward from `v4.2.1` to `v4.4.6` on `main`. Four upgrades that made multi-agent work feel calm day-to-day:

1. **Zero-blocking WorkMate Collaboration Briefs** — shared goals, constraints, reversible roles & read-only diff/fingerprint checks.
2. **Official Preset Mates** — quiet background assistants (`Inbox Signal`, `KB Hygiene`, `Code Guard`) with one clean `!` panel instead of silent failures.
3. **Zero-port in-process Playwright browser** — ARIA snapshots, OAuth popups & explicit human handoff inside the sidecar preview pane.
4. **Live ACP progress + safe forward-as-quote** — full long messages and cross-thread images staged in the composer for your final send.

Bring your own Codex / Claude Code / Gemini subscriptions. No credit markup.
https://duolaamengweb3.github.io/duolawork/?lang=en

## 发布状态

按用户最新要求，不发布 X。本文件保留为可选文案和素材包；没有提交 X 发帖，也没有向即刻、小红书、B 站发送内容。GitHub Release、README、官网及 Social Preview 的实际状态见 [交付记录](delivery.md)。

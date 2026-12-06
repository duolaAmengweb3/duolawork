# DuolaWork v4 验收记录

实施范围以 [M1–M5 交接手册](duolawork-v4-agent-handoff.md) 为准。此文档区分源码验证、隔离安装包验证与生产激活。M1、M2 尚未作为 v4 版本发布到生产，后续阶段完成后统一激活。

## M1 已完成

提交 `83aaab8`。项目分组、置顶列表、底部唯一设置入口与六个设置分类已落地，旧链接兼容，手机通知和设备管理移入设置。

- 完整服务端与浏览器回归 149 项通过，手机端 11 项通过。
- 1360、390、280 像素宽度的浅色与深色截图位于 `release/v4/m1/`。
- 首屏与核心分包预算、禁止原生 select/details/datalist 的规则均保持生效。

## M2 已完成

HTTP、SQLite、定时任务和远程中继改为独立后台进程，桌面通过带本机凭证的 WebSocket 连接。默认退出桌面保留后台，开发环境使用 8790 与独立资料目录，不开启生产手机中继。原生产资料继续沿用 `duolawork-v2-files`，不搬动已有文件。

- 完整回归 155 项通过，0 失败、0 跳过。记录 `release/v4/m2/full-tests.log`。
- 专项测试覆盖后台在桌面退出后继续完成任务、重新开窗复用原进程、运行时文件 0600 与 32 字节随机连接凭证、离线桌面错误、更新等待执行结束。
- 在隔离 Electron 的主进程阻塞 800ms 期间，HTTP 健康请求的测试断言为小于 50ms。该测试模拟同步退出确认框占用主进程，不宣称人工操作过系统弹窗。
- 实际启动 8790 开发沙盒时，8780 健康正常且生产 buildId 不变。
- 签名安装包两次冷启动与持久化检查通过，退出后无 `dw2-pkg-smoke` 遗留进程。记录 `release/v4/m2/package.log`。
- MCP 连接被执行端拒绝时，默认取消。只有用户明确批准才允许当前回合减少工具，下一回合重新确认。卡片与缺少工具的提示均经脱敏。
- 全量回归发现并修复设置页通知监听中断与预览网址编辑竞争。相关 9 项浏览器验证通过，记录 `release/v4/m2/ui-regressions.log`。

测试默认使用 Playwright 随包 Chromium，避免依赖本机 Chrome 的安装状态。需要测试系统 Chrome 时可设置 `DUOLAWORK_TEST_BROWSER=chrome`。根目录与手机测试默认并发数为 2。

## 待完成

- M3 51,000 个全部跟踪文件的 3 秒压力目标；功能实现与其他验收见下节。
- M5 全文检索、受控委托、历史导入和完整发布验收。

## M3 实施与验收

线程工作树、现有工作树切换、Git 暂存/提交/推拉/历史、PR/CI/Issue、后台状态关注、四档权限、结构化方案批准和原生分叉均已接入界面与线程工具。Claude 使用持久双向 stream-json，审批响应与插话走同一 stdin，断线和未批准均取消；跨执行端接手继续使用现有有界交接机制。配置页可保存项目默认环境、成员、模型和开发脚本。

- 完整回归 164 项通过，0 失败、0 跳过；手机 11 项通过。新增后端 8 项以及真实 Chromium Git/PR/Plan 操作均通过。输出在 `release/v4/m3/`。
- Git UI 在临时真实仓库完成单文件暂存、提交与推送到本地 bare origin。PR 界面和方案批准完成桌面/390px 手机布局验证，浅深色截图在同一目录。
- 在自有私有仓库 `duolaAmengweb3/duolawork-v4-acceptance-20261206` 完成真实 PR #1：创建、读取正文和差异、读取失败 CI 日志、关注状态、提交绑定当前 SHA 的评审、评论、拒绝过期 SHA 合并、最终 squash 合并；Issue #2 创建、关联、评论后关闭。CI 为明确设计的失败夹具。重复 poll 未重复唤醒：1 次变化，1 次回合。该仓库无用户业务数据。
- 真实 Codex 0.172.0：批准/拒绝编辑、自动编辑拦命令、Plan 调研后批准执行、运行中插话均通过。原生 `thread/fork` 返回独立会话 ID。只读会话的原生 DuolaBase MCP 可执行工具数为 0，避免文件只读但外部工具仍可写。
- **已验证并修正手册映射假设**：Codex `on-request + workspace-write` 会直接运行工作区内命令，不能实现界面描述的命令确认。因此自动编辑采用 `untrusted + workspace-write`，人工审批采用 `untrusted + read-only`，由原生 fileChange/commandExecution 回调逐次确认。工作树内自动编辑不弹卡，命令拒绝后未写入文件。官方应用服务协议参考：https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md 。
- 真实 Agy：编辑批准/拒绝、自动编辑后拦命令、只读 Plan 提交与批准执行、运行中插话均通过。修复了只读权限误拒绝 `submit_plan` 以及只有结构化方案、无末尾正文时被当成空回复的问题。拒绝原生操作时 ACP 会终止当前回合并显示拒绝原因。
- Claude 真实模型验收按用户 2026-12-06 明确指示取消：没有 Claude 账号，不再要求登录，也不作为交付阻断。持久进程、审批允许/拒绝、自动编辑范围、只读工具、插话双结果和方案批准的受控协议测试已通过；这些不替代真实 Claude 账号验收。
- **工作树性能实测范围**：`/Users/duola/Desktop/applestore` 顶层并非 Git 仓库，不能按手册直接创建工作树。其有效子仓库 `apps/live/35_Mealry` 创建约 79ms、迁出约 60ms，保持原目录改动；HTTP 健康约 1ms。另加的 51,000 个全部跟踪文件压力夹具，在开启 Git 并行检出后约 3.98s/3.94s，未达到 3s 目标；服务健康约 8ms，未阻塞。保留完整检出，不通过删文件或稀疏检出来掩盖耗时。

Claude 不列为待办；大仓压力耗时仍需在最终签收中明确列出，不将未达标压力指标标为通过。


## M4 已完成（2026-12-06）

- 内置终端使用真实 node-pty N-API 与懒加载 xterm。终端支持交互输入、尺寸调整、64 KiB 断线回放、项目脚本与本机端口预览；原始输出不写入聊天历史或 SSE。
- 原生预览包含多标签、隔离命名 Profile、完整 AX 树与 iframe、全部动作、64 KiB 求值、等待、对话框、PNG 和 WebM 录制。验证码与私密输入的拒绝路径已验证。录制结果写入本地并可重新下载。
- 原生集成发现并修复：在新 WebContentsView 尚未建立 renderer 时调用原生尺寸仿真，会导致 Electron SIGSEGV；现在在导航就绪后应用尺寸。验收同时覆盖对话框后新建标签、录屏后新建标签及独立 Profile Cookie 隔离。
- iOS 与 Android 真正启动、PNG 截图及右侧面板显示均通过。测试线程绑定 `/Users/duola/Desktop/applestore`。复用已启动的 iPhone 17 Pro Max；创建专用 Android `DuolaWork_V4_QA`，验收后关闭，未关闭用户原有 iOS 模拟器。
- 内联 HTML 已验证隔离脚本、自然高度、浅深色同步和分叉保留；原生 html_preview 返回实际高度与 PNG。
- 主项目 `npm run build && npm test`：168 PASS / 0 FAIL / 0 SKIP。补充真实 xterm 命令输入断言后，原生全工具套件再次通过。手机 typecheck/build/test：11 PASS / 0 FAIL / 0 SKIP。
- `npm run package:mac`：ad-hoc 签名成功，两次隔离冷启动、状态保留、打包版 PTY `pwd && node -v`、刷新回放全部通过。包体 core gzip 259.62 KiB，入口约 71.63 KiB，xterm 未预加载。
- 录屏经 ffprobe 独立解码为 VP8，12 帧有效。证据保存在本机 `release/v4/m4/` 的 full-tests.log、mobile.log、package-mac.log、native-cdp.log、devices-live.log 及截图/WebM。真实 iOS/Android 面板截图已人工查看。
- 此阶段只完成构建、隔离验收和源码提交，生产激活留在 M5 总验收之后。

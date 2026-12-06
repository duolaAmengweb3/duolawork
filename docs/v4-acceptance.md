# DuolaWork v4 验收记录

实施范围以 [M1–M5 交接手册](duolawork-v4-agent-handoff.md) 为准。M1–M5 已合入主线并随 4.0.0 激活到本机生产与公网入口；云端执行节点也已升级。此文档区分源码、隔离安装包与生产实测，并单列未计为通过的检查。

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

## 发布状态

- 最终签名 Mac 包、Android 更新源与生产激活已完成，结果见文末。Claude 真实账号验收按用户要求取消；iOS 额外原生接入检查未计为通过。

## M3 实施与验收

线程工作树、现有工作树切换、Git 暂存/提交/推拉/历史、PR/CI/Issue、后台状态关注、四档权限、结构化方案批准和原生分叉均已接入界面与线程工具。Claude 使用持久双向 stream-json，审批响应与插话走同一 stdin，断线和未批准均取消；跨执行端接手继续使用现有有界交接机制。配置页可保存项目默认环境、成员、模型和开发脚本。

- 完整回归 164 项通过，0 失败、0 跳过；手机 11 项通过。新增后端 8 项以及真实 Chromium Git/PR/Plan 操作均通过。输出在 `release/v4/m3/`。
- Git UI 在临时真实仓库完成单文件暂存、提交与推送到本地 bare origin。PR 界面和方案批准完成桌面/390px 手机布局验证，浅深色截图在同一目录。
- 在自有私有仓库 `duolaAmengweb3/duolawork-v4-acceptance-20261206` 完成真实 PR #1：创建、读取正文和差异、读取失败 CI 日志、关注状态、提交绑定当前 SHA 的评审、评论、拒绝过期 SHA 合并、最终 squash 合并；Issue #2 创建、关联、评论后关闭。CI 为明确设计的失败夹具。重复 poll 未重复唤醒：1 次变化，1 次回合。该仓库无用户业务数据。
- 真实 Codex 0.172.0：批准/拒绝编辑、自动编辑拦命令、Plan 调研后批准执行、运行中插话均通过。原生 `thread/fork` 返回独立会话 ID。只读会话的原生 DuolaBase MCP 可执行工具数为 0，避免文件只读但外部工具仍可写。
- **已验证并修正手册映射假设**：Codex `on-request + workspace-write` 会直接运行工作区内命令，不能实现界面描述的命令确认。因此自动编辑采用 `untrusted + workspace-write`，人工审批采用 `untrusted + read-only`，由原生 fileChange/commandExecution 回调逐次确认。工作树内自动编辑不弹卡，命令拒绝后未写入文件。官方应用服务协议参考：https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md 。
- 真实 Agy：编辑批准/拒绝、自动编辑后拦命令、只读 Plan 提交与批准执行、运行中插话均通过。修复了只读权限误拒绝 `submit_plan` 以及只有结构化方案、无末尾正文时被当成空回复的问题。拒绝原生操作时 ACP 会终止当前回合并显示拒绝原因。
- Claude 真实模型验收按用户 2026-12-06 明确指示取消：没有 Claude 账号，不再要求登录，也不作为交付阻断。持久进程、审批允许/拒绝、自动编辑范围、只读工具、插话双结果和方案批准的受控协议测试已通过；这些不替代真实 Claude 账号验收。
- **工作树性能实测范围**：`/Users/duola/Desktop/applestore` 顶层是多项目聚合目录，并非 Git 仓库；其有效子仓库 `apps/live/35_Mealry` 新建约 90.6ms、迁出约 59.3ms。额外 51,000 个全部跟踪文件的完整检出夹具，新建 2757ms、迁出 2780ms；执行期间 54 次健康请求最高 8.7ms。按本机实测将 Git 并行检出从 8 调为 4，达成 3s 目标，没有删文件、稀疏检出或提前返回。证据 `release/v4/m5/worktree-benchmark.log`。

Claude 真实账号验收已按用户明确要求取消，不要求重新登录；大仓压力指标已在 M5 补齐。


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


## M5 已完成

- 跨线程搜索使用 SQLite FTS5：英文 unicode61、中文 trigram，两个汉字的短词用原生 SQLite 匹配。插入、修改、删除、改标题和首次回填均有覆盖；触发器只使用 SQLite 内置功能，旧版程序回退后仍能正常写入。2 万条消息的英文与中文长词检索合计约 1.2ms，短词也验证命中。
- 搜索侧栏可以定位消息，打开导入历史或已归档对话时保持只读。`thread_list/search/read/launch/send/transfer` 已接入，长消息支持序号与 textOffset 游标，分叉保留历史，merge_back 返回上下文并保留代码合并的显式审查步骤。
- `delegate_task` 默认并发 3，可在常规设置调整为 1–6；深度固定 1，子任务没有继续派发入口。停止请求并行发出，未收到执行端确认时继续占用名额。子任务权限不高于父会话，成员必须能访问对应工作区，独立工作区使用真实 Git Worktree。
- 结果通过持久队列回到父会话；已归档父会话恢复后补投，重启不会重复投递。JSON Schema 校验后的 submit_output 可作为完整交付。桌面/390px 手机界面覆盖搜索、只读归档、新建子任务、进度、一键停止以及子会话返回主会话。
- **真实 Codex**：`gpt-6.2-sol` 主会话通过原生工具派发两个独立工作树任务，分别修改实现与编写单测；两名子任务提交文件与结构化结果，自动回传两条队列，主会话合入两分支并提交集成说明。独立复跑 6 项测试全绿，两个子提交均是主分支祖先，共 5 次原生回合。证据 `release/v4/m5/native-codex-report.json`。
- **真实 Agy**：只读回合经 thread_search 取到未写在提示词中的历史 nonce，同时读取项目 `.agents/skills/` 与 AGENTS.md 并执行约定标记。没有启用写操作。证据 `release/v4/m5/native-agy-report.json`。Claude 只保留受控驱动测试，按用户要求不做真实账号验收。
- T3 导入支持本机实际 `orchestration_v2_projection_*` 与旧 projection SQLite，以及线程 JSON/JSONL/导出目录；源 SQLite 以 readOnly 打开。真实当前线程 dry-run 识别到 1 个线程、1530 条文本消息，未执行实际历史迁入。隔离导入验证源文件 SHA 不变、重复执行零重复；文本存入只读归档并可检索。附件文件、账号密钥和 CLI 运行会话不迁移。
- `node scripts/import-t3-archive.mjs --source <导出或SQLite> --dry-run` 预演；实际导入必须另传 `--target <隔离目标SQLite>`。构建需先完成，脚本拒绝覆盖源文件及运行中的目标数据库。
- 新增 `npm run release:android` 与 `npm run publish:mobile`：先构建签名 APK，再验证包名、版本、真实签名与 SHA，原子发布到运行工作台的手机更新源。更新文件名带内容摘要，拒绝更换签名、降版或复用版本号覆盖不同 APK。
- 版本统一为 4.0.0，Android/iOS build 16。最终安装与上线结果见下一节，未把源码测试当成生产已生效。

## 最终构建与手机安装验收（2026-12-06）

- 主项目完整回归 **178 PASS / 0 FAIL / 0 SKIP**；手机完整回归 **11 PASS / 0 FAIL / 0 SKIP**。手机 typecheck 与 4.0.0 build 均通过，iOS 模拟器原生 Xcode 构建成功。
- 专用 Android 模拟器实际安装旧版 3.2.1（code 15）、以原生接入链接登录，再使用相同签名覆盖安装 4.0.0（code 16）。重新从桌面入口启动后，服务端确认沿用同一认证 session，直接进入原会话，未要求重新接入。旧版在连接后自动检查更新两次。证据 `release/v4/m5/native-mobile.log` 与升级前后截图。
- 4.0.0 APK 实际签名 SHA-256 与既有更新源一致。APK SHA-256 为 `4e589f7a8e1360aa4899d4ddbc9d3c691004d89c954ec5d8271302761c7b3447`。Android 的系统安装确认仍由用户完成；没有宣称已安装到用户的实体手机。
- iOS 原生包编译、安装及启动通过；首次接入链接停在系统“在 DuolaWork 中打开”确认，当前电脑控制接口无法取得模拟器窗口，因此未把 iOS 接入与 Keychain 恢复计为通过。此项是额外手机原生检查，不替代已通过的 M4 iOS 设备面板与手机浏览器连接恢复测试。没有修改用户原有模拟器。
- 正式激活门禁发现并修复：升级排空模式错误拦截桌面就绪通知。通知现走本机专用通道，后台有桌面桥时必须验证其令牌，跨站与远程请求拒绝；通知不提前恢复任务。回滚安装包后会自动重启并核对原版服务。新增对应回归断言，完整 **178 项再次通过**；签名包冒烟改为排空状态冷启动，验证就绪后才恢复任务。

## 生产发布与最终核验（2026-12-06）

- 运行代码提交 `9ec2d8e`，版本 **4.0.0**，buildId **`20261206114936-ecc33647`**。`npm run package:mac` 完成 ad-hoc 签名；两次排空状态冷启动、渲染就绪、恢复任务、持久化与真实 PTY 执行均通过。
- `npm run activate:local` 成功，安装位置 `release/DuolaWork.app`。本机与 `https://work.manyaitool.com/api/v2/health` 均返回相同 buildId、`desktopReady=true` 与相同 renderedBuildId。已独立比对实际服务的 HTML、入口脚本与样式文件字节；后台 `draining=false`、桌面桥连接正常。实际窗口截图位于 `evidence/v2-final/desktop-activated.png`。
- `Gemini2VPS ACP` 节点使用现有监督升级通道从 `5939e13` 升到 **`9ec2d8e` / 4.0.0**，收到 `succeeded` 并保持在线。升级后原生远程模型列表 RPC 成功，约 2070ms；未改动其凭证与服务安装入口，也未执行用户日报作为测试。
- Android 更新源已通过 `npm run publish:mobile` 发布到实际运行目录 `~/.config/agent-hub/mobile-releases`。本机更新接口返回 code 16，且通过公网入口下载的完整 APK 与清单 SHA-256、4,302,351 字节大小完全一致。手机下次自动检查可发现新版，系统安装确认仍须由用户完成。
- 升级前后逐行哈希核对：**12 份资料、17 个资料版本、2 个目录**及资料文件/链接表均未变化；**5 个任务配置**及其绑定保持一致，其中 3 个 Xhunter 任务仍为 08:00 / 14:00 / 20:00、Asia/Shanghai、启用状态；**6 个受保护凭证与连接配置文件**完全一致，DuolaBase 配置值未改变。
- 运行工作台的 DuolaBase 连接器列表与 Vault 元数据查询成功，并使用原有凭证完成真实 GitHub `get_me`，账号为既有 `duolaAmengweb3`。没有仅以健康状态代替实际连接器操作，也未读取或打印凭证明文。
- 全量回归为 **178 PASS / 0 FAIL / 0 SKIP**，手机为 **11 PASS / 0 FAIL / 0 SKIP**。入口 gzip **71.63 KiB**、核心分包合计 **264.42 KiB**，重型 xterm 按需加载。未新发真实推送通知，也未提前触发日报；通知逻辑已在受控回归覆盖，原有任务、资料和连接的生产配置已核对保留。

本机证据目录 `release/v4/m5/` 包含 upgrade-fix-tests.log、mobile-tests.log、package-mac.log、activate-local.log、production-signoff.json、production-node-report.json、remote-catalog-report.json、connector-live-report.json、relay-mobile-report.json 和 Android 升级前后截图。证据与安装包按仓库规则留在本机，未提交凭证、数据库或私人历史到 Git。

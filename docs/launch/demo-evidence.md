# 主线与 WorkMate：首次公开演示

2026-12-08，在隔离的 4.2.1 工作台运行同一项任务两次。使用真实原生 Codex，不使用模拟驱动，也没有改写生成的聊天回复。公开录屏为真实记录回看与压缩剪辑；仅隐藏账号额度，输入数据均为虚构示例。剪辑中的分屏用于对照，产品本身通过主线 / Mate 标签和侧栏切换会话。

## 输入与任务

同一份 [18 行 channels.csv](demo/single-thread-channels.csv)，SHA-256 为 `d1f202a43b60b06c32db4db2996ba72af6b0878a0cdfd6ea343ac00286ffa483`。任务为按渠道汇总 spend / revenue / orders、计算 ROAS，写入 `summary.csv`；用独立进程重读结果核对；撰写下一月 3,000 元预算建议，并保存到协作空间。

两组均用同一本机 Codex 原生账号、`gpt-6.1-sol / high`。已逐一读取这四个演示原生回合的 `turn_context` 核实模型与 effort；没有更改已有 CLI 配置。运行源码为 `cb5b5c3`（4.2.1，运行代码与 `80f0317` 相同）。

单会话组直接执行原始任务；WorkMate 组在相同原始任务外增加路由指令：主线交给已有副驾，副驾执行后返回结果，主线读取交付文档再给结论。因此模型配置与输入数据对齐，完整提示和总工作量并不相同。

## 本次实际结果

| 统计项 | 单会话主线 | WorkMate 方案主线 | WorkMate 执行会话 |
| --- | ---: | ---: | ---: |
| Agent 回复数 | 1 | 2 | 1 |
| 工具记录数 | 6 | 2 | 5 |
| 其中命令执行记录 | 5 | 0 | 3 |

“工具记录数”统计已完成 Agent 消息中持久化 `toolTrace` 的条目。它不是模型请求数、消息总数或 Token 数；UI 默认会折叠这些条目。WorkMate 方案总计 **7 项操作**，单会话 **6 项操作**。主线保留了委派、结果回传和读文档验收，执行命令留在副驾。主线的完整路由提示仍较长，本次不声称总滚动屏数更少。

独立按原始 CSV 重算，并逐渠道核对两份 `summary.csv`：Search 为 9,200 / 36,800 / 460，Social 为 7,400 / 18,500 / 370，Email 为 2,550 / 15,300 / 306。投放、收入、订单总和均为 **19,150 元 / 70,600 元 / 1,136 单**，三渠道 ROAS 分别为 4.00 / 2.50 / 6.00。两份报告都提出 960 / 600 / 1,440 元分配，合计 3,000 元，并保留历史建议与渠道扩量的限制。

## 可复查文件

- [完整统计及文件 SHA-256](demo/results.json)
- [单会话记录](demo/baseline-transcript.json)、[主线记录](demo/main-transcript.json)、[副驾记录](demo/mate-transcript.json)：保留完整业务文本与工具摘要，仅将内部 ID 换为占位符。
- 单会话：[输入](demo/single-thread-channels.csv)、[汇总](demo/single-thread-summary.csv)、[报告](demo/single-thread-report.md)。
- WorkMate：[输入](demo/main-and-workmate-channels.csv)、[汇总](demo/main-and-workmate-summary.csv)、[报告](demo/main-and-workmate-report.md)。
- [30 秒公开剪辑](../assets/demo/main-workmate-demo.mp4)、[会话切换 GIF](../assets/demo/workmate.gif)、[交付阅读 GIF](../assets/demo/space.gif)。

## 结论的边界

这证明一次实际工作流可以把命令执行和迭代放进独立副驾，再把有来源的结果与文档交回主线。每种工作流只运行了一次，路由指令、上下文和实际请求数有差异；不是性能、准确率或费用基准，也不证明普遍的降噪比例。主线仍保留原始需求、回传和验收成本。完整 `providerUsage` 原始计数保存在统计 JSON 中，不把主线可见操作减少当作总算力减少。

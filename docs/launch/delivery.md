# 2026-12-08 发布与素材交付记录

本轮围绕已经确定的项目定位完成发布材料；运行安装包使用已验收的 4.2.1，不以新构建覆盖原包。并行维护提交 `72eee2c` 已由既有维护流程进入主干，包含去版本化的欢迎标题与读取 package.json 的开发版本兜底；本轮不会重做它的部署。

## 已核实的交付

- 4.0.0 → 4.2.1 Changelog 与 4.2.1 双语 Release 说明。
- 4.2.1 独立原生演示：同一 18 行 CSV、Codex `gpt-6.1-sol / high`；两组汇总产物独立重算通过。[证据与限制](demo-evidence.md)。
- 新版中英工作台截图、阅读器截图、浅深色中英架构 / 工作流 SVG 与 PNG、1280 × 640 分享图。
- 30 秒 MP4 + 两段 GIF；真实会话记录回看，隐藏账号额度，未重写聊天内容。
- 双语静态官网；1440 / 390 / 320 像素检查、语言切换和刷新保持、资源加载与视频跳转播放检查。
- 相关既有后台 / 侧栏 / BYOS 欢迎页回归 15/15 通过，无跳过。桌面版本兜底另验证缺失、损坏与有效元数据三种情况。使用隔离 4.2.1 源码并应用两处文案 / 版本兜底修改；不将其当作 4.2.2 的全量验收。
- Mac 安装包内部签名、DMG 校验和与 Apple Silicon 架构核实；ad-hoc 签名、无 Apple 公证。Android APK 与已发布 code 39 的 SHA-256 完全相同，apksigner 与包版本读取通过。
- GitHub Settings 已上传新版 Social Preview；界面显示新图，GraphQL `usesCustomOpenGraphImage=true`。

## 外部发布状态

- 主干材料提交 `92d5c18` 已推送。
- [GitHub 4.2.1 Release](https://github.com/duolaAmengweb3/duolawork/releases/tag/v4.2.1) 已公开，含 Mac Apple Silicon DMG、Android APK 与两份 SHA-256。标签 `v4.2.1` 绑定 `cb5b5c3`。
- GitHub Social Preview 已保存，仓库 GraphQL 返回自定义图片 URL；[官网](https://duolaamengweb3.github.io/duolawork/) 的同版 Open Graph / Twitter 大卡片已配置。
- [官网部署](https://github.com/duolaAmengweb3/duolawork/actions/runs/47995236063) 的 build / publish 均成功。首轮旧版动作未读到已上传产物；改用官方 v5 上传 / 部署动作与依赖明确的两个 job 后部署通过。
- 公网实机验证：中文桌面与英文手机页面均返回 200、无横向溢出或页面错误，图片正常加载，30 秒视频可跳转并播放；MP4、两段 GIF 和分享图的公网字节 SHA-256 与本地产物一致。仓库 Homepage 已指向官网。
- 从 GitHub Release 重新完整下载 DMG（133,826,606 字节）和 APK（4,339,497 字节），均与同批 SHA-256 文件匹配。Mac 下载为已验收 .app 的 DMG 封装，没有重新生成不同的应用构建。
- 标签解析为 `cb5b5c3bd26682a2ff5f657b2ad1d7eb6091b579`；GitHub Latest 为 `v4.2.1`。
- 社媒文案、封面与 30 秒 MP4 已就绪；用户随后明确要求不发 X，已停止该操作，没有提交发帖。其余社媒未发送。

- 仓库全量 CI（主干 `8e16ac5`）仍在执行 Linux / macOS 全量测试；本轮已完成的 15 项回归与官网、安装包检查独立记录，不将运行中的检查报为通过。

## 维护方式

- 修改官网源码：`docs/site/`。运行 `node scripts/build-site.mjs`，静态输出 `dist/site/`；无需安装额外依赖。
- 官网通过 `.github/workflows/site.yml` 部署到 GitHub Pages，仅发布静态产物。更新首页文案与素材会自动触发部署。
- 架构图源生成脚本：`node scripts/marketing/render-diagrams.mjs`；更新 SVG 后应同步导出 PNG。
- 媒体原始会话与统计位于 `docs/launch/demo/`；保留原始分母，不把主线操作减少当作总费用下降。

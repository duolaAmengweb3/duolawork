# 2026-12-08 发布与素材交付记录

本轮围绕已经确定的项目定位完成发布材料；运行安装包使用已验收的 4.2.1，不以新构建覆盖原包。并行维护提交 `72eee2c` 已由既有维护流程进入主干，包含去版本化的欢迎标题与读取 package.json 的开发版本兜底；本轮不会重做它的部署。

## 已核实的交付

- 4.0.0 → 4.2.1 Changelog 与 4.2.1 双语 Release 说明。
- 4.2.1 独立原生演示：同一 18 行 CSV、Codex `gpt-6.1-sol / high`；两组汇总产物独立重算通过。[证据与限制](demo-evidence.md)。
- 新版中英工作台截图、阅读器截图、浅深色中英架构 / 工作流 SVG 与 PNG、1280 × 640 分享图。
- 30 秒 MP4 + 两段 GIF；真实会话记录回看，隐藏账号额度，未重写聊天内容。
- 双语静态官网；1440 / 390 / 320 像素检查、语言切换和刷新保持、资源加载与视频跳转播放检查。
- 相关既有后台 / 侧栏 / BYOS 欢迎页回归 15/15 通过，无跳过。使用隔离 4.2.1 源码并应用两处文案 / 版本兜底修改；不将其当作 4.2.2 的全量验收。
- Mac 安装包内部签名、DMG 校验和与 Apple Silicon 架构核实；ad-hoc 签名、无 Apple 公证。Android APK 与已发布 code 39 的 SHA-256 完全相同。
- GitHub Settings 已上传新版 Social Preview；界面显示新图，GraphQL `usesCustomOpenGraphImage=true`。

## 外部发布状态

- 主干材料提交 `92d5c18` 已推送。
- [GitHub 4.2.1 Release](https://github.com/duolaAmengweb3/duolawork/releases/tag/v4.2.1) 已公开，含 Mac Apple Silicon DMG、Android APK 与两份 SHA-256。标签 `v4.2.1` 绑定 `cb5b5c3`。
- GitHub Social Preview 已保存，仓库 GraphQL 返回自定义图片 URL；[官网](https://duolaamengweb3.github.io/duolawork/) 的同版 Open Graph / Twitter 大卡片已配置。
- 首次 Pages 上传成功但 deploy-pages v4 的即时列表返回 0 个产物。现改用已核实的官方 v5 上传 / 部署动作，并将构建、部署设为有依赖的两个 job；等待这一版本的实际部署核验。
- 社媒首发文案、封面与 30 秒 MP4 已就绪，实际发送回执尚未取得。

## 维护方式

- 修改官网源码：`docs/site/`。运行 `node scripts/build-site.mjs`，静态输出 `dist/site/`；无需安装额外依赖。
- 官网通过 `.github/workflows/site.yml` 部署到 GitHub Pages，仅发布静态产物。更新首页文案与素材会自动触发部署。
- 架构图源生成脚本：`node scripts/marketing/render-diagrams.mjs`；更新 SVG 后应同步导出 PNG。
- 媒体原始会话与统计位于 `docs/launch/demo/`；保留原始分母，不把主线操作减少当作总费用下降。

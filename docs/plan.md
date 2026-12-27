# 计划

行为见[规格](spec.md)。勾选表示这一步的检查已通过。

- [x] 1. 骨架：内核入口、记录存储、调用约定、浏览器测试。检查：`npm run check`。
- [x] 2. 阅读：解析 EPUB、分页、排版、划线、书签、搜索、脚注。检查：规格第 10 节的性能目标，恶意 EPUB 测试，两种浏览器引擎的端到端测试。
- [x] 3. 书架和书源：导入、分组、笔记汇总、Gutenberg、OPDS、书籍信息。检查：用本地替身服务测试每个来源的成功和失败。
- [x] 4. 账号和同步：账号服务、设备批准、iroh 同步、注销。检查：两台以上模拟设备的端到端测试，覆盖规格第 13 节的 4、5、7。
- [x] 5. AI 和学习：三种来源、试用额度、排队、前情提要、出题、学习记录。检查：替身程序测试全部状态，再用真实来源各测一次。
- [x] 6. 官方内容包：3 本公版书。检查：格式测试，另一位读者对照原文核对每一题。
- [x] 7. 安装包：macOS、Windows、Linux、iOS、安卓。检查：每个包都启动一次，完成登录、打开书、翻页。
- [x] 8. 合并、独立评审、全平台验收。检查：[验收](eval.md)逐条有证据。
- [x] 9. 全书翻译：见[变更说明](../changes/book-translation-v1/README.md)。检查：规格第 13 节的 11，以及 `npm run check`。
- [ ] 10. 自动升级：从 GitHub 升级电脑上的应用。检查：用两个真实的 GitHub 版本，在 macOS、Windows 和 Linux 上各升级一次。见[变更说明](../changes/auto-update-v1/README.md)。
- [ ] 11. 登录后自动启动：见[变更说明](../changes/start-at-login-v1/README.md)。检查：在 macOS、Windows 和 Linux 上各重启一次电脑，登录后从手机提问。
- [ ] 12. Linux 的 server 模式：见[变更说明](../changes/host-mode-v1/README.md)。检查：重启一台真实的 Linux 电脑，不登录，从手机提问。
- [ ] 13. 去掉账号，改用配对码：见[变更说明](../changes/pairing-code-v1/README.md)。它代替第 4 步的账号服务和第 5 步的试用额度。检查：`npm run check`，再用真实的手机和电脑在两个网络之间配对一次。
- [ ] 14. 学习页：每天的话和提问框，去掉蜗牛壳。检查：`npm run check`，再在真实的电脑和手机上收到一天的话。见[变更说明](../changes/daily-message-v1/README.md)。
- [x] 15. 插件：每本书单独打开，见[变更说明](../changes/book-plugins-v1/README.md)。检查：规格第 13 节的 12，以及 `npm run check`。
- [ ] 16. 阅读时间和日历：见[变更说明](../changes/reading-time-v1/README.md)。检查：`npm run check`，再在真实的手机和电脑上各读一段时间，对照手表。

第 2 到第 7 步同时进行。每一步只改自己的目录。共用文件 `src/commands.ts`、`src/styles.css` 和 `crates/core/src/app.rs` 有变化时，由负责整合的人合并。

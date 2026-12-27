# 验收

> 本页记录有账号的第一版。2026-12-27 去掉了账号、批准、注销和试用额度，这些行不再适用。新的证据见[变更说明](../changes/pairing-code-v1/README.md)。

本页记录第一版的证据。状态有三种：

- **已测**：自动测试在 Chromium 和 WebKit 里通过，使用真实的内核。
- **已在模拟器测**：在真实的应用外壳里通过，使用模拟器、容器或 GitHub 的电脑，没有用真实的手机。
- **部分**：证据里写明还缺什么。

测试名称对应 `e2e/*.spec.ts` 里的标题。更新于 2026-12-25，应用代码为提交 `ed78f2a`。这个提交在 GitHub 上通过 `check.yml` 和 `packages.yml` 的全部检查。

## 1. 功能清单

| 功能 | 状态 | 证据 |
| --- | --- | --- |
| iOS、安卓、Windows、macOS、Linux | 已在模拟器测 | 五个平台都有安装包，都通过 `e2e/native/`：登录、打开书、翻页、划线、重启。Windows 的检查在 GitHub 的电脑上运行 |
| 墨水屏：无动画、高对比 | 已测 | the settings change the language and the appearance |
| 墨水屏：音量键翻页 | 已在模拟器测 | `e2e/native/android.mjs` |
| 大书的性能 | 已测 | 5.2 MB、102 万字的书，发布版，空闲的 Mac，测 3 轮，取最慢值。Chromium：打开 146 毫秒，导入 28 毫秒，搜索 11 毫秒。WebKit：打开 68 毫秒，导入 34 毫秒，搜索 12 毫秒。两种引擎一共翻页 2400 次，其中一半在 600 行的长表格里：中位数 2 到 5 毫秒，最慢 19 毫秒，没有一次超过 50 毫秒。以上在 `8388f69` 上测量。`ed78f2a` 在不空闲的 Mac 上又测 2 轮：打开最慢 252 毫秒，1600 次翻页最慢 32 毫秒，仍然达到目标。测量方法：`e2e/reader-speed.spec.ts` |
| 界面中文、英文 | 已测 | the settings change the language and the appearance |
| 导入：文件、拖拽 | 已测 | imports many files；takes files from a drop and from the system |
| 导入：系统分享、打开方式 | 已在模拟器测 | `e2e/native/android.mjs`、`e2e/native/ios.mjs` |
| 书架：封面、最近阅读、进度 | 已测 | searches and selects books, the last read one first |
| 搜索、排序、选择、删除 | 已测 | searches and selects books, the last read one first；deletes books only after a confirmation, and the records stay |
| Project Gutenberg | 已测 | finds a book at Project Gutenberg；另用真实服务手工核对一次 |
| 书籍信息 | 已测 | looks up a book and replaces only the selected parts |
| OPDS 书源 | 已测 | adds a catalog with a password |
| 字体、字号、行距、边距 | 已测 | the place stays when the window, the text size and the mode change |
| 日间、夜间、护眼 | 已测 | 主题：白、深色、米黄、墨水屏 |
| 翻页、滚动 | 已测 | all ways to turn a page work；scroll mode continues over the chapters |
| 中文标点、避头尾 | 已测 | quotation marks are wide in Chinese；旧系统的 WebView 可能不挤压标点 |
| 图片放大、表格、代码 | 已测 | nothing on a narrow page is wider than the page |
| 目录、章节和百分比、回到原处 | 已测 | contents, search and bookmarks lead to the text；the line with the chapter and the percentage opens the contents |
| 记住位置 | 已测 | the book opens at the last place；只看一眼不会覆盖另一台设备更新的位置 |
| 书内搜索 | 已测 | contents, search and bookmarks lead to the text |
| 脚注弹出 | 已测 | footnotes open next to the text |
| 书签 | 已测 | contents, search and bookmarks lead to the text |
| 划线、批注 | 已测 | highlights and notes are saved；a click on the page does not lose the text of a note |
| 笔记汇总 | 已测 | the notes of all books are in one place and open the book |
| 邮箱验证码登录 | 已测 | a new user signs in with a code from the mail；真实邮件服务没有测试 |
| 新设备由电脑批准 | 已测 | a computer approves a new device without the settings |
| 多设备同步 | 已测 | books and notes go in both directions；a removed device signs out and cannot sync again |
| 电脑提供 AI 和同步 | 已测 | the computer answers a question from the phone |
| 在外面连接家里的电脑 | 部分 | 一台 Mac 上的两个进程经过公共中继同步成功，见[网络](network.md#使用的外部服务器)。中继限速，大文件很慢。手测：一台 Fedora 电脑和一部安卓手机在另一个网络，都和这台 Mac 同步成功。当时三台设备都开着 Tailscale，同步可能走了这条线路，所以没有 Tailscale 的情况还没有测试 |
| 没有网络也能读书 | 已测 | the app opens without the account server；edits without a connection meet later |
| 注销账号 | 已测 | a deleted account leaves nothing on this device；断网注销失败后，本机数据保留 |
| 选中文字提问 | 已测 | the user selects text in the book and asks about it；`claude` 和 `codex` 各用真实账号核对过 |
| 手机用文字提问 | 已测 | the computer answers a question from the phone；a question on a phone without a computer waits |
| 问答有记录，关联原文 | 已测 | the notes of all books are in one place and open the book；换账号后看不到上一个用户没有发出的问题 |
| 试用额度 | 已测 | 浏览器测试使用真实的账号服务和模型服务的替身 |
| 官方内容包的前情提要 | 已测 | the recap waits before a chapter |
| 出题和安排 | 已测 | the exercises of a chapter show the mistake, the correct answer and the result。界面不再显示复习安排，见[变更说明](../changes/daily-message-v1/README.md) |
| 学习记录 | 已测 | the panel of a chapter shows the recap, the ideas and the exercises |

表里的行数多于清单的 36 项，因为有的功能需要分开检查。

## 2. 规格第 13 节

| 条目 | 状态 | 证据 |
| --- | --- | --- |
| 1. 五个平台的安装包 | 已在模拟器测 | 都已生成并启动过，结果见[平台改动](../changes/platform-v1/README.md) |
| 2. 新用户不连接电脑也能读书、看前情提要、提问和答题 | 已测 | `e2e/learn.spec.ts`、`e2e/answers.spec.ts` |
| 3. 三种导入方式 | 已在模拟器测 | 选择和拖拽：`e2e/library.spec.ts`。分享和打开方式：`e2e/native/` |
| 4. 两台设备同步，断网后合并 | 已测 | `e2e/sync.spec.ts`、`crates/core/src/sync/tests.rs` |
| 5. 未批准和被移除的设备不能同步 | 已测 | `e2e/account.spec.ts`、`crates/core/src/sync/tests.rs` |
| 6. 手机的问题由电脑回答，电脑离线时排队 | 已测 | `e2e/answers.spec.ts` |
| 7. 切换账号后看不到上一个账号的内容 | 已测 | `e2e/account.spec.ts`、`e2e/reader-sync.spec.ts` |
| 8. 恶意 EPUB 不能运行脚本、读取包外文件或联网 | 已测 | `crates/core/src/book/tests.rs`、`e2e/reader.spec.ts` |
| 9. 第 10 节的性能目标 | 已测 | 四项都达到，2026-12-25 在 Mac 上测量，数字见“大书的性能”。手机、Windows 和 Linux 上没有测量 |
| 10. 不联网的选词释义 | 已测 | `e2e/reader-dictionary.spec.ts` 在 Chromium 和 WebKit 上通过。安装包和真机上没有测试 |

## 3. 内容包

3 个内容包共 192 道题。337 处引文由内核核对位置。另一位读者读完全部题目，没有发现错误答案。其中发现的 3 处引文差异已改正，`packs/build/check.mjs` 现在也检查文字里的引文。

13 本真实的公版 EPUB 在手机和电脑大小下检查过，正文和原文件一致。

## 4. 手工测试

2026-12-25，在真实设备上测试 `ed78f2a` 的安装包。Mac 运行账号服务，另外两台设备在别的网络。

| 设备 | 结果 |
| --- | --- |
| Fedora 45 电脑，`.rpm` | 测试者报告：除阅读观感和练习要以后微调，其他项目正常。Mac 上的同步数据可以核对：登录、批准、导入两本书、阅读进度，以及一个由 Mac 上的 AI 回答的问题 |
| 安卓手机，APK | 同步数据可以核对：登录、批准、打开书、阅读进度。没有收到手机的逐项测试结果 |
| Mac，Apple 芯片 | 同步数据可以核对：登录、批准另外两台设备、阅读进度、一条划线 |

同步数据里没有批注，所以断网写批注再合并这一项，只有自动测试的证据。

## 5. 没有验证的部分

- 真实的邮件服务、试用额度背后的真实模型服务。
- 普通账号下的 Windows 应用。GitHub 的检查使用管理员权限，也不会遇到 SmartScreen 的提示。
- macOS 的 Intel 部分和安卓的 armv7 部分。
- Linux 应用曾有一次在页面关闭后没有退出，只在测试工具关闭页面后出现，没有找到触发条件。应用自己的退出命令 54 次都有效。
- 两个不同网络之间、没有 Tailscale 的同步。
- 安卓手机的触摸、键盘、音量键和分享。真实的 iPhone 和墨水屏设备。
- Fedora 上的 AppImage。在容器里，它两次都没有正常退出，原因没有找到。
- Standard Ebooks 的真实文件。该站的 robots.txt 不允许自动下载，需要人工下载后测试。
- 发布前待确认：Project Gutenberg 的 robots.txt 不允许自动程序访问搜索地址。应用只在读者主动搜索时访问，但还没有向对方确认。

## 6. 意外和改进

- 没有窗口的浏览器测试看不到表格让页面停止响应的问题。真实窗口的手工检查先发现了它。以后每个阶段都要在真实窗口里走一遍手测步骤。
- 修复会带来新问题。重新连接的修复引起了一个没有停顿的循环，由最后一轮评审发现。以后每次修改同步，都要测试“一直失败”的情况。
- 13 本真实的书发现了 5 个样书没有的问题。以后先用真实的书测试，再写样书。
- 原生外壳的检查做得太晚。网页链接、文件名和 iOS 链接的问题本来可以更早发现。
- 在 GitHub 的 Linux 上第一次运行浏览器测试，发现了 Mac 上看不到的问题。翻页后 0.8 秒才保存位置，会盖过另一台设备的新位置。设备很慢时，读完的一章会漏算。以后从第一个合并请求开始，就在不同的系统上运行全部测试。

# 应用外壳与安装包

- 日期：2026-12-25
- 需求来源：[计划](../../docs/plan.md)第 7 步。

## 目标

- 用 Tauri 2 做一个外壳，在 macOS、Windows、Linux、iOS 和安卓上运行同一个界面和内核。
- 每个平台有一个打包脚本，产物放在 `dist-packages/`。
- 每个平台有一个原生检查，真实启动应用。

## 非目标

- 不做正式签名、公证和自动更新。
- 不上架应用商店。
- 不做开机自动启动。

## 不变行为

`src/api.ts` 的调用约定不变。浏览器测试继续使用 `crates/dev`。

## 行为

- 桌面版关闭窗口后继续运行，仍然提供 AI 和同步。托盘菜单和应用菜单可以关闭这个行为，也可以退出。系统没有托盘时，关闭窗口就是退出。
- 打开、拖入或分享的文件通过 `window` 事件 `paige:open-files` 交给界面。界面没有监听时，文件等待，不丢失。
- 外部链接在系统浏览器打开。应用窗口不离开自己的页面。
- 界面只有监听事件的权限，没有文件、命令行和网络的权限。

## 接口

- `call` 的 `shell.state`、`shell.setKeepRunning` 和 `shell.quit` 只在桌面版存在。浏览器测试返回 `unknownCommand`。
- 环境变量 `PAIGE_DATA` 指定数据目录，只用于测试。设置后，浏览数据不保存，也不限制单个进程。
- 构建时的环境变量 `PAIGE_SERVER` 指定账号服务的地址，默认 `http://127.0.0.1:8787`。
- Cargo 功能 `e2e` 打开一个测试端口。打包脚本不启用它。

## 验收

1. 应用真实启动，界面能调用内核，错误带有 `code`。
2. 界面加载之前和之后打开的文件，都各收到一次。
3. 内容安全策略阻止外部请求和脚本。
4. 每个平台的安装包或模拟器包能启动。

## 验证

以下结果来自 2026-12-25 的骨架界面。真实界面的登录、打开书和翻页还没有在原生外壳里检查。

| 平台 | 命令 | 结果 |
| --- | --- | --- |
| macOS arm64 | `node e2e/native/macos.mjs` | 11 项通过 |
| macOS 通用包 | `packaging/macos.sh` | 签名和 dmg 校验通过，应用启动 |
| 安卓 | `node e2e/native/android.mjs` | 13 项通过，连续 4 次 |
| 安卓发布包 | `packaging/android.sh` | 在模拟器中安装并启动 |
| Linux deb 和 AppImage | `e2e/native/linux.sh` | 全部通过 |
| Nix（aarch64） | `nix build` | 构建成功，应用启动 |
| iOS 模拟器 | `node e2e/native/ios.mjs` | 9 项通过 |
| Windows | `packaging/windows.sh` | 只生成了安装包 |

安卓检查发现一个问题：点击网页链接后，应用停止响应。原因是打开链接的调用在主线程等待主线程。现在另一个线程打开链接。

## 限制

- Windows 应用还没有启动过。`packages.yml` 会在 `windows-latest` 上安装并检查它。
- macOS 的 Intel 部分只构建，没有启动。
- macOS 的托盘、菜单、复制粘贴和真实拖放需要解锁的屏幕，还没有检查。
- GNOME 没有 AppIndicator 扩展时不显示托盘。再次启动应用会显示窗口。
- 安卓最低版本是 7.0，系统 WebView 需要 105 或更新。
- 真实 iPhone 需要自己的签名团队，还没有检查。

# 安装包

每个平台一个脚本。产物放在 `dist-packages/`，不进入仓库。先运行 `npm ci`。

| 平台 | 脚本 | 产物 | 最低系统 |
| --- | --- | --- | --- |
| macOS | `packaging/macos.sh` | `.app` 和 `.dmg`，支持 Apple 芯片和 Intel | macOS 12 |
| Windows | `packaging/windows.sh` | x64 安装程序 | Windows 10 |
| Linux | `packaging/linux.sh` | x86_64 的 `.deb`、`.rpm`、AppImage 和 `paige-host` | glibc 2.35，例如 Ubuntu 22.04 |
| NixOS | `nix run .` | Nix flake | nixos-unstable |
| 安卓 | `packaging/android.sh` | arm64 和 armv7 通用的 APK | 安卓 7，WebView 105 |
| iOS | `packaging/ios.sh` | 模拟器用的 `.app` | iOS 16 |

这些包只用于测试。只有 macOS 的包可以用正式证书签名，见 [macOS](#macos)。

## macOS

`packaging/macos.sh` 使用这台 Mac 上的第一个 Developer ID Application 证书签名。有多个证书时，用环境变量 `APPLE_SIGNING_IDENTITY` 指定一个。查看证书：

    security find-identity -v -p codesigning

macOS 按证书识别应用。使用同一个证书时，更新后的小舒可以直接读取钥匙串，macOS 不询问密码。

没有证书时，脚本使用临时签名。每次打包的临时签名都不同，所以每次更新后，macOS 都会询问钥匙串密码。在 GitHub Actions 里，只有 `Release` 流程使用证书，其他流程打的包是临时签名。

从临时签名的包换到证书签名的包时，macOS 会再次询问。它检查两项权限，所以同一个条目可能连续询问两次。每次都输入密码，选“始终允许”。选“允许”只对这一次有效，下次启动还会询问。

应用没有公证。从网上下载的应用第一次打开时，macOS 会拦截。打开“系统设置 → 隐私与安全性”，点击“仍要打开”。本机打包的应用不受影响。

## Windows

安装程序没有签名。SmartScreen 提示时，点击“更多信息 → 仍要运行”。没有 WebView2 的系统会联网下载它。

小舒不需要管理员权限，安装在当前用户的目录里。

## Fedora

安装 `.rpm`，依赖由系统安装：

    sudo dnf install ./Paige-0.1.0-1.x86_64.rpm

窗口空白时，先用 `WEBKIT_DISABLE_DMABUF_RENDERER=1 paige` 启动。

不要在 Fedora 上使用 AppImage。在容器里的 Fedora 45 上，它能启动，但两次都没有正常退出，原因没有找到。

## Linux 的 server 模式

`paige-host` 是没有窗口的小舒，适合一直开着的 Linux 电脑。电脑重启后，没有人登录，它也会运行。它需要 systemd 和 glibc 2.35。

1. 解压到当前用户的目录：

       mkdir -p ~/.local/bin
       tar -xzf paige-host_0.1.0_linux_x86_64.tar.gz -C ~/.local/bin paige-host

2. 连接手机或另一台电脑。终端显示配对码，在另一台设备的“设置 → 连接设备”里输入它：

       ~/.local/bin/paige-host connect

   也可以输入另一台设备显示的配对码：`paige-host connect 12345678`。

3. 选择 AI。使用 `claude` 或 `codex` 时，先用同一个用户安装并登录这个程序：

       ~/.local/bin/paige-host ai claude

4. 让它随电脑启动：

       ~/.local/bin/paige-host install

   终端提示运行 `sudo loginctl enable-linger "$USER"` 时，运行它。否则服务只在用户登录后启动。

用 `paige-host status` 查看状态，用 `paige-host help` 查看全部命令。

更新时，先下载新版本，再运行第 1 步的解压命令和 `paige-host install`。它不会自动更新。各设备的版本不同时，同步可能停止。

- 磁盘加密并且开机要输入密码时，输入密码以后服务才会启动。
- 电脑睡眠时，它不能回答问题。
- 设备的私钥和 API 密钥存在 `~/.local/share/paige-host`，没有加密，只有当前用户能读取。备份时注意保护这个目录。

`e2e/native/host.sh` 在带有 systemd 的容器里检查安装、崩溃和重启。

## NixOS

直接运行：

    nix run .

安装到系统时，把 `packages.x86_64-linux.default` 加入 `environment.systemPackages`。

GNOME 默认没有托盘，需要 AppIndicator 扩展。没有托盘图标时，再次启动小舒就能打开窗口。

## 安卓

本机的调试密钥签署 APK。换一台电脑打包后，需要先卸载旧的应用。

旧的墨水屏设备要先更新 Android System WebView。版本低于 105 时，小舒会提示更新。

## iPhone 真机

1. 在 Xcode 里打开 `src-tauri/gen/apple/paige-app.xcodeproj`。
2. 选择目标 `paige-app_iOS`，打开“Signing & Capabilities”，选择自己的团队。
3. 运行下面的命令，它会构建界面并打开 Xcode：

       APPLE_DEVELOPMENT_TEAM=<团队 ID> npx tauri ios build --open

4. 在 Xcode 里选择 iPhone，点击运行。

修改 `project.yml` 后，在 `src-tauri/gen/apple` 里运行 `xcodegen generate`。

`packaging/ios.sh` 需要与 Xcode 的 SDK 版本相同的模拟器系统。提示 `Xcode Simulator SDK … is not installed` 时，运行 `xcodebuild -downloadPlatform iOS`。

## 图标

`packaging/icon/draw.mjs` 用代码画图标。修改后运行 `packaging/icon/build.sh`，它会更新所有平台的图标。

## 安卓的许可列表

关于页列出应用使用的全部开源软件。修改 `src-tauri/gen/android` 的依赖后，先运行 `packaging/android.sh`，再运行 `node scripts/licences-android.mjs`。

## 发布

电脑上的小舒从 GitHub 的最新正式版自动升级，规则见[规格第 14 节](../docs/spec.md#14-自动升级)。

第一次发布前，在 GitHub 仓库里设置三个密钥。缺少任何一个，`Release` 流程都会停止。

| 密钥 | 内容 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 升级私钥的内容。私钥没有密码 |
| `APPLE_CERTIFICATE` | Developer ID Application 证书和它的私钥，`.p12` 文件的 base64 编码 |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 `.p12` 文件时设置的密码，不能为空 |

升级私钥不进入仓库，需要另外备份。它丢失后，已安装的小舒不能再升级。

设置证书：

1. 打开“钥匙串访问 → 登录 → 我的证书”，选中 Developer ID Application 证书。
2. 导出为 `.p12` 文件，设置一个密码。不要把文件放进仓库。
3. 上传证书和密码。第二个命令会要求输入密码：

       base64 -i <文件>.p12 | gh secret set APPLE_CERTIFICATE
       gh secret set APPLE_CERTIFICATE_PASSWORD

4. 删除 `.p12` 文件。

一直使用同一个团队的证书。换成另一个团队后，macOS 会再次询问钥匙串密码。

每次发布：

1. 修改 `package.json` 的版本，运行 `npm install --package-lock-only`，合并到 `main`。
2. 给这个提交加标签 `v版本号`，推送标签。
3. `Release` 流程打包、检查、签名，并生成发布草稿。标签和版本不一致时，流程停止。
4. 下载草稿里的安装包，手工检查。
5. 在 GitHub 上发布草稿。发布后，用户的小舒会开始升级。

草稿和标为 Pre-release 的版本不会触发升级。不要只删除有问题的版本，要发布一个版本号更高的修复版，因为应用不会降级。

也可以在本机运行 `node packaging/release.mjs <安装包目录>`。它生成签名和 `latest.json`，不上传文件。

## 原生检查

| 平台 | 命令 |
| --- | --- |
| macOS | `npx tauri build --debug --features e2e --bundles app`，然后 `node e2e/native/macos.mjs` |
| Linux | `e2e/native/linux.sh deb` 和 `e2e/native/linux.sh appimage` |
| 安卓 | `node e2e/native/android.mjs <APK>` |
| iOS | `node e2e/native/ios.mjs <Paige.app>` |
| Windows | GitHub Actions 的 `Packages` |

功能 `e2e` 会打开本机的一个测试端口，只用于检查，不用于发布。

### Windows 检查

`e2e/native/windows.mjs` 检查安装好的正式应用，它没有测试端口。检查分两步：

1. 像用户一样启动应用，不加任何调试参数。应用必须导入一本书。
2. 给 WebView2 加调试端口，再通过 DevTools 协议操作页面。

GitHub 的机器用管理员权限运行应用。从 150 版开始，WebView2 在这种情况下忽略 `WEBVIEW2_*` 环境变量，只接受整台电脑的策略。检查依次尝试环境变量、注册表策略和没有管理员权限的启动，并打印哪一种有效。GitHub 上有效的是注册表策略：

    HKLM\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments

只有设置了环境变量 `CI` 时，检查才写这个策略，结束时删除它。不要在自己的电脑上设置 `CI`。

不使用 msedgedriver：它把文件参数当成浏览器开关，而且连接超时。

### Linux 检查

- Xvfb 要加 `-noreset`。没有这个参数时，最后一个窗口关闭后 Xvfb 会重置，并在这段时间拒绝新的连接。
- 启动下一个应用之前，先等上一个窗口消失。否则检查会把旧窗口当成新窗口。
- 用应用自己的退出命令结束应用，再结束 WebDriver。WebDriver 回答时，应用还在运行。曾经有一个没有页面的应用留了下来。
- 应用没有窗口时，检查打印退出码、信号和线程的状态。

失败时，两个平台的截图和日志都在 `test-results/native/`。GitHub 会上传它们。

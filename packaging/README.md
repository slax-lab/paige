# 安装包

每个平台一个脚本。产物放在 `dist-packages/`，不进入仓库。先运行 `npm ci`。

| 平台 | 脚本 | 产物 | 最低系统 |
| --- | --- | --- | --- |
| macOS | `packaging/macos.sh` | `.app` 和 `.dmg`，支持 Apple 芯片和 Intel | macOS 12 |
| Windows | `packaging/windows.sh` | x64 安装程序 | Windows 10 |
| Linux | `packaging/linux.sh` | x86_64 的 `.deb` 和 AppImage | glibc 2.35，例如 Ubuntu 22.04 |
| NixOS | `nix run .` | Nix flake | nixos-unstable |
| 安卓 | `packaging/android.sh` | arm64 和 armv7 通用的 APK | 安卓 7，WebView 105 |
| iOS | `packaging/ios.sh` | 模拟器用的 `.app` | iOS 16 |
| 账号服务 | `packaging/server.sh` | macOS 上双击启动的文件夹 | macOS 12 |

这些包只用于测试，没有正式签名。

## 账号服务的地址

打包时用环境变量 `PAIGE_SERVER` 指定，默认是 `http://127.0.0.1:8787`。手机不能使用这个默认地址，需要填写电脑在局域网里的地址：

    PAIGE_SERVER=http://192.168.1.20:8787 packaging/android.sh

用户也可以在登录页修改地址。

## macOS

应用只有临时签名。从网上下载的应用第一次打开时，macOS 会拦截。打开“系统设置 → 隐私与安全性”，点击“仍要打开”。本机打包的应用不受影响。

## Windows

安装程序没有签名。SmartScreen 提示时，点击“更多信息 → 仍要运行”。没有 WebView2 的系统会联网下载它。

## NixOS

直接运行：

    nix run .

安装到系统时，把 `packages.x86_64-linux.default` 加入 `environment.systemPackages`。指定账号服务的地址：

    paige.override { server = "https://example.com"; }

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

## 图标

`packaging/icon/draw.mjs` 用代码画图标。修改后运行 `packaging/icon/build.sh`，它会更新所有平台的图标。

## 原生检查

| 平台 | 命令 |
| --- | --- |
| macOS | `npx tauri build --debug --features e2e --bundles app`，然后 `node e2e/native/macos.mjs` |
| Linux | `e2e/native/linux.sh deb` 和 `e2e/native/linux.sh appimage` |
| 安卓 | `node e2e/native/android.mjs <APK>` |
| iOS | `node e2e/native/ios.mjs <Paige.app>` |
| Windows | GitHub Actions 的 `Packages` |

功能 `e2e` 会打开本机的一个测试端口，只用于检查，不用于发布。

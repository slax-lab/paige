# 小舒 / Paige

> 陪你慢慢读懂一本书。
>
> Read slowly. Learn deeply.

小舒是一个学习 Agent，从电子书开始。你带来一本书，小舒陪你读完、问懂、练会。

## 状态

正在开发第一版。进度见[计划](docs/plan.md)。

## 插件

插件给一本书增加功能，例如标出人物。它是一个 JSON 文件，不需要写代码。制作方法见[插件](plugins/README.md)。

## 开发

先读 [AGENTS.md](AGENTS.md)。需要 Rust 和 Node.js 22 以上版本。

    npm install
    npm run check

在浏览器里开发，用真实内核和一个本机测试账号：

    cargo run -p paige-dev -- /tmp/paige-data 4100 http://127.0.0.1:8787 signed-in
    npm run dev

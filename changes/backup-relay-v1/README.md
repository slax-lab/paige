# 备用中转

- 日期：2026-12-29
- 需求来源：Luca 要求小舒在 n0 公司的服务不能使用时，可以改用 Syncthing 的中转服务器。书也经过它传输。

## 目标

- n0 公司的查找服务或中继不能使用时，已配对的设备仍能找到电脑，并同步、提问和下载书。
- 用户只在电脑上填写一次中转地址。

## 非目标

- 不内置公共中转的列表。Syncthing 的公共中转由志愿者运行，要先得到项目方的同意。
- 不改变配对。配对仍使用 n0 公司的查找服务。
- 不使用 Syncthing 的同步协议，只使用它的中转协议。
- 不增加自定义的 iroh 中继地址。

## 不变行为

- 默认关闭。没有设置时，应用不连接任何新的服务器。
- 平时的连接方式能用时，不经过备用中转。
- 同步的消息、版本号、加密和设备名单不变。

## 做法

- `crates/core/src/sync/syncthing.rs` 是 iroh 的一个自定义传输方式。它把 iroh 的数据包放进 Syncthing 中转的 TCP 会话。
- 电脑一直在中转服务器等待。地址写进同步的 `deviceRelay` 记录。
- 新的命令是 `devices.relay` 和 `devices.setRelay`。`paige-host` 增加 `paige-host relay`。
- 新的直接依赖是 `rcgen`，用来生成证书。`rustls`、`tokio-rustls`、`iroh-base`、`n0-watcher` 和 `noq-udp` 原来就是间接依赖。

规则见[规格第 6 节](../../docs/spec.md#6-同步)，隐私见[网络](../../docs/network.md#备用中转)。

## 数据去向

新的接收方只有用户填写的中转服务器。它看不到内容，能看到网络地址、时间和数据量。用户关闭设置后，电脑立即断开。

## 平台

- 电脑：设置在“设置 → 设备与同步 → 备用中转”。
- 手机和墨水屏：没有设置。只在平时的方式失败时连接中转，不在后台等待。

## 验收

| 操作 | 预期结果 | 测试 |
| --- | --- | --- |
| 只留下中转这一条路，传文字和 2 MB 文件 | 内容完整 | `text_and_a_file_come_through_the_relay_only` |
| 平时的方式都不通，手机重新打开 | 经过中转连接并同步 | `the_backup_relay_connects_devices_when_the_other_ways_fail` |
| 中转服务器拒绝其中一方 | 自动换一个会话 | `a_refused_side_gets_a_new_session_soon` |
| 服务器的证书和地址里的 `id` 不一致 | 不连接 | `a_relay_with_another_certificate_gets_nothing` |
| 填写错误的地址，或在手机上设置 | 返回错误，不保存 | `only_a_connected_computer_takes_a_correct_relay` |
| 在界面上设置、查看状态和关闭 | 状态正确，手机没有这个设置 | `e2e/devices.spec.ts` |

## 验证结果

- 文档等检查 45 项，Rust 测试 362 项，前端单元测试 114 项，端到端测试 483 项，全部通过。端到端测试跳过 31 项，Rust 测试跳过 2 项。
- 本机运行官方的 `strelaysrv` 2.2.0，不加入公共中转。只留下中转这一条路时，文字逐段到达，5 MB 的文件内容完整。
- 两个真实的 `paige-host` 进程：平时的方式不通时，经过中转连接。关闭中转后，显示不在线。
- `strelaysrv` 在双方同时加入会话时，偶尔拒绝其中一方。修改前，96 次连接有 3 次失败。修改后，128 次连接全部成功，没有出现拒绝。
- 较早的一次端到端测试里，“the draft of a question stays when the user closes the panel” 失败一次。随后重复 15 次和最后一次完整运行都通过，原因没有找到。

## 限制

- 没有测试真实的手机、移动网络、经过互联网的速度和耗电。手测步骤见[手工测试](../../docs/manual-test.md)。
- iroh 的自定义传输接口标为不稳定，升级 iroh 时可能要修改代码。
- 设备断开并重新配对后，要重新填写中转地址。
- 中转地址里的密码会同步到用户的全部设备，和其他同步记录一样保存。

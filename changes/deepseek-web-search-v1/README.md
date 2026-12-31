# 全网搜索由 DeepSeek 完成

- 日期：2026-12-31
- 需求来源：Luca 要求全网搜索只由 DeepSeek 完成，并修改规格第 11 节。

## 目标

- 电脑选择 DeepSeek API 后，“找书”同时查找全网。
- 使用固定的小模型 `deepseek-flash` 和 DeepSeek 的联网工具 `deepseek_web_search`、`deepseek_read_url`。
- 只发送搜索的文字。用户停止搜索、开始新搜索或返回首页时，请求停止。

## 非目标

- Claude、ChatGPT 等程序和其他 API 不做全网搜索。
- 手机不做全网搜索。

## 不变行为

- 搜索框同时查找 Project Gutenberg 和用户的书库。
- 用户选择 AI 后，旧的失败搜索重新开始，已有的结果留下。
- 下载和导入 EPUB 的流程不变。

## 验收

| 输入与操作 | 预期结果 | 测试 |
| --- | --- | --- |
| 选 DeepSeek，搜书名 | 发出带两个联网工具和 `deepseek-flash` 的请求，显示找到的 EPUB | `crates/core/src/ai/source_tests.rs`、`e2e/sources.spec.ts` |
| 选其他 API 或程序 | 不做全网搜索 | `other_sources_do_not_search_the_web` |
| 手机找书 | 只查书库和 Gutenberg | `a phone searches only the catalogs` |
| 搜索中停止、重试或返回 | 连接关闭，结果按界面显示 | `the user stops the search of the AI` |

## 验证结果

- `cargo clippy --workspace --all-targets -- -D warnings` 通过。
- `cargo test -p paige-core`：430 个通过，2 个忽略。
- `npm test`：150 个通过；`npm run build` 通过。
- `npx playwright test e2e/sources.spec.ts --project desktop`：19 个通过。

## 限制

- 只在实际使用 DeepSeek API 时联网。测试使用本机替身，没有访问真实 DeepSeek 账号。

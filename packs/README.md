# 内容包

一个内容包对应一本书：`packs/<ID>/pack.json` 和 `packs/<ID>/book.epub`。官方内容包只用公版书。

## 格式

```json
{
  "id": "nahan",
  "title": "呐喊",
  "author": "鲁迅",
  "language": "zh",
  "version": 1,
  "source": "原文的来源和版权状态",
  "startChapter": "ch07",
  "chapters": [
    {
      "id": "ch02",
      "title": "狂人日记",
      "units": ["text/ch02.xhtml"],
      "recap": "这一章之前发生了什么。",
      "ideas": [{ "title": "吃人", "text": "……", "quote": "原文里的一句话" }],
      "exercises": [
        {
          "id": "nahan-ch02-1",
          "type": "choice",
          "question": "……",
          "options": ["……", "……", "……", "……"],
          "answer": 0,
          "explanation": "……",
          "quote": "支持答案的原文"
        },
        {
          "id": "nahan-ch02-2",
          "type": "open",
          "question": "……",
          "answer": "参考答案",
          "explanation": "……",
          "quote": "支持答案的原文"
        }
      ]
    }
  ]
}
```

- `recap`、`ideas` 和题目使用书的语言。
- `recap` 只写这一章之前的内容。第一章的 `recap` 是空字符串。短篇集写前几篇之间的联系，不把无关的故事说成连续情节。
- `quote` 与书中文字逐字相同，并且在这一章的 `units` 里只出现一次。应用用它计算位置，重复的引文会指向错误的地方。
- 前情提要、要点和题目里用引号标出的原文，与书中文字相同。引号里不是原文时，例如译文或例句，写进 `packs/build/check.mjs` 的例外列表，并说明理由。
- 每章有 2 到 4 个要点、3 到 5 道题。选择题有 4 个选项，正确选项的位置要分散。
- 题目的 `id` 以内容包的 `id` 开头。学习记录用它区分不同内容包的题目。
- 题目只问这一章能回答的事。解析说明为什么对，以及容易错在哪里。

## 检查

`node packs/build/check.mjs <ID>` 检查一个内容包的格式、引文和选项。

`cargo test -p paige-core packs` 检查全部官方内容包：格式、ID 不重复、`units` 存在、`quote` 能找到、每章的数量。

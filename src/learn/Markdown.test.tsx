import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { Markdown } from "./Markdown";

afterEach(cleanup);

const html = (text: string) => render(<Markdown text={text} />).container.firstElementChild?.innerHTML;

test("shows the simple Markdown of an answer", () => {
  expect(html("## 意思\n先**停**再*走*。\n第二行 `code`")).toBe(
    '<p class="learn-markdown-heading">意思</p><p>先<strong>停</strong>再<em>走</em>。<br>第二行 <code>code</code></p>',
  );
  expect(html("- 一\n- 二\n  接着\n\n- 三\n\n完")).toBe("<ul><li>一</li><li>二<br>接着</li><li>三</li></ul><p>完</p>");
  expect(html("3. a\n4. b")).toBe('<ol start="3"><li>a</li><li>b</li></ol>');
  expect(html("> 引文\n\n---\n\n```js\n<b>*x*</b>\n```")).toBe(
    "<blockquote>引文</blockquote><pre>&lt;b&gt;*x*&lt;/b&gt;</pre>",
  );
});

test("never makes elements from HTML, images or links", () => {
  const { container } = render(
    <Markdown
      text={
        '<img src=x onerror=alert(1)><script>x</script> ![图](https://a.example/p.png) [看这里](javascript:alert(1)) [书](https://b.example/ "t")'
      }
    />,
  );
  expect(container.querySelector("img, script, a, iframe")).toBeNull();
  expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  expect(container.textContent).toContain("图");
  expect(container.textContent).toContain("书 (https://b.example/)");
});

test("shows a part of an answer that still arrives", () => {
  for (const text of ["", "**没有", "```\n代码", "- ", "[a](", "1."]) expect(() => html(text)).not.toThrow();
  expect(html("```\n代码")).toBe("<pre>代码</pre>");
});

test("a hostile answer does not block the interface", () => {
  const start = performance.now();
  for (const piece of ["*", "[", "![", "`", "> ", "- ", "**a", "[a](", "#"]) html(piece.repeat(20_000));
  expect(performance.now() - start).toBeLessThan(3000);
});

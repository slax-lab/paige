// The books of the native checks. Usage: node e2e/native/books.mjs <directory>
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { epub, png, sampleBook } from "../epub.ts";

const rows = Array.from({ length: 30 }, (_, row) => `<tr>${[1, 2, 3, 4].map((cell) => `<td>第${row + 1}行第${cell}格，这里有一些文字。</td>`).join("")}</tr>`);
const text = "<p>从前有一只蜗牛，它走得很慢，可是它每天都走。</p>".repeat(30);

/** Tables with 30 rows once stopped the page in Chromium. */
const tables = () =>
  epub({
    title: "长表格",
    author: "Test",
    chapters: {
      "one.xhtml": { title: "第一章", body: `<h1>第一章</h1><p>开头<sup><a epub:type="noteref" href="#n1">[1]</a></sup>。</p>${text}<aside epub:type="footnote" id="n1"><p>一条脚注。</p></aside>` },
      "two.xhtml": { title: "第二章", body: `<h1>第二章</h1><p>表格<sup><a epub:type="noteref" href="#n2">[2]</a></sup>在这里。</p><table border="1">${rows.join("")}</table>${text}<aside epub:type="footnote" id="n2"><p>表格的脚注。</p></aside>` },
      "three.xhtml": { title: "第三章", body: `<h1>第三章</h1>${text}` },
    },
    files: { "cover.png": png(300, 420) },
  });

/** A file with many pictures, about 60 MB. Each picture has other bytes, so the file does not shrink. */
const large = () => {
  const files = {};
  for (let index = 0; index < 30; index++) {
    const noise = Buffer.alloc(2 << 20);
    let seed = index + 1;
    for (let at = 0; at < noise.length; at += 4) noise.writeUInt32LE((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), at);
    files[`images/${index}.bin`] = noise;
  }
  return epub({ title: "很大的书", chapters: { "one.xhtml": { title: "第一章", body: `<h1>第一章</h1>${text}` } }, files });
};

/** Writes the books and returns their paths. */
export function writeBooks(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const books = { sample: sampleBook(), tables: tables(), large: large() };
  return Object.fromEntries(
    Object.entries(books).map(([name, content]) => {
      const file = path.join(directory, `${name}.epub`);
      fs.writeFileSync(file, content);
      return [name, file];
    }),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(writeBooks(process.argv[2]));

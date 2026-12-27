import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import type { Device } from "./device";

/** Builds a ZIP file. The dates are always the same, so the same content has the same SHA-256. */
export function zip(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content as string);
    const packed = deflateRawSync(data, { level: 1 });
    const path = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    parts.push(Buffer.from("PK\x03\x04"), common, path, packed);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, rest, path);
    offset += 30 + path.length + packed.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, list, end]);
}

/** A picture with diagonal stripes. */
export function png(width: number, height: number): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = ((x + y) >> 5) % 2 ? [56, 102, 73] : [226, 236, 228];
      rows.set(color, y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(body.length + 8);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), body.length + 4);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const start = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");
  return Buffer.concat([start, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

interface BookOptions {
  title: string;
  author?: string;
  language?: string;
  rtl?: boolean;
  /** The body of each chapter. The key is the path. */
  chapters: Record<string, { title?: string; body: string }>;
  css?: string;
  /** The path of the cover in `files`. */
  cover?: string;
  files?: Record<string, string | Buffer>;
}

export function epub({ title, author = "", language = "zh-CN", rtl, chapters, css = "", cover, files = {} }: BookOptions): Buffer {
  const list = Object.entries(chapters);
  const up = (path: string) => "../".repeat(path.split("/").length - 1);
  const page = (path: string, body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${language}">` +
    `<head><title/><link rel="stylesheet" href="${up(path)}style.css"/></head><body>${body}</body></html>`;
  const items = list.map(([path], index) => `<item id="c${index}" href="${path}" media-type="application/xhtml+xml"/>`);
  if (cover) items.push(`<item id="cover" href="${cover}" properties="cover-image" media-type="image/png"/>`);
  const refs = list.map((_, index) => `<itemref idref="c${index}"/>`);
  const links = list.filter(([, { title }]) => title).map(([path, { title }]) => `<li><a href="${path}">${title}</a></li>`);
  return zip({
    mimetype: "application/epub+zip",
    "META-INF/container.xml":
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    "OEBPS/content.opf":
      `<package version="3.0"><metadata><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>${language}</dc:language></metadata>` +
      `<manifest><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>${items.join("")}</manifest>` +
      `<spine${rtl ? ' page-progression-direction="rtl"' : ""}>${refs.join("")}</spine></package>`,
    "OEBPS/nav.xhtml": page("nav.xhtml", `<nav epub:type="toc"><ol>${links.join("")}</ol></nav>`),
    "OEBPS/style.css": css,
    ...Object.fromEntries(list.map(([path, { body }]) => [`OEBPS/${path}`, page(path, body)])),
    ...Object.fromEntries(Object.entries(files).map(([path, content]) => [`OEBPS/${path}`, content])),
  });
}

export async function importBook(device: Device, bytes: Buffer): Promise<string> {
  const response = await fetch(`${device.url}/core/import/test.epub`, { method: "POST", body: new Uint8Array(bytes) });
  const reply = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(reply));
  return reply.id;
}

// 鲁迅《狂人日记》，1918 年。作者于 1936 年去世，作品属于公有领域。
const diary = [
  "今天晚上，很好的月光。",
  "我不见他，已是三十多年；今天见了，精神分外爽快。才知道以前的三十多年，全是发昏；然而须十分小心。不然，那赵家的狗，何以看我两眼呢？",
  "我怕得有理。",
  "今天全没月光，我知道不妙。早上小心出门，赵贵翁的眼色便怪：似乎怕我，似乎想害我。还有七八个人，交头接耳的议论我，又怕我看见。",
  "我想：我同赵贵翁有什么仇，同路上的人又有什么仇；只有廿年以前，把古久先生的陈年流水簿子，踹了一脚，古久先生很不高兴。",
  "晚上总是睡不着。凡事须得研究，才会明白。",
];

// Lewis Carroll, "Alice's Adventures in Wonderland", 1865. Public domain.
const alice = [
  "Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do: once or twice she had peeped into the book her sister was reading, but it had no pictures or conversations in it, “and what is the use of a book,” thought Alice “without pictures or conversations?”",
  "So she was considering in her own mind (as well as she could, for the hot day made her feel very sleepy and stupid), whether the pleasure of making a daisy-chain would be worth the trouble of getting up and picking the daisies, when suddenly a White Rabbit with pink eyes ran close by her.",
];

const paragraphs = (text: string[], times: number) =>
  Array.from({ length: times }, () => text.map((line) => `<p>${line}</p>`).join("\n")).join("\n");

/** A normal book with the things that readers meet: notes, links, pictures, tables and code. */
export function sampleBook(): Buffer {
  return epub({
    title: "呐喊（测试）",
    author: "鲁迅",
    css: "h1{text-align:center;color:#333} p{text-indent:2em;margin:0} .box{background:#eee;color:#000}",
    chapters: {
      "text/cover.xhtml": { body: '<div><img src="../images/cover.png" alt="封面"/></div>' },
      "text/one.xhtml": {
        title: "狂人日记",
        body:
          `<h1>狂人日记</h1><p>某君昆仲，今隐其名<sup><a epub:type="noteref" href="#n1">[1]</a></sup>，皆余昔日在中学时良友；见<a href="three.xhtml#rabbit">第三章</a>和<a href="https://example.com/a?b=1&amp;c=2">网页</a>。</p>` +
          `${paragraphs(diary, 12)}<p id="last">救救孩子……</p><aside epub:type="footnote" id="n1"><p><a href="#r">[1]</a> 昆仲：对别人兄弟的敬称。</p></aside>`,
      },
      "text/two.xhtml": {
        title: "图片与表格",
        body:
          `<h1>图片与表格</h1><p>他说：「好。」（笑）然后用Rust写了100行code。</p><p><img src="../images/wide.png" alt="宽图"/></p>` +
          `<table border="1"><tr>${Array.from({ length: 9 }, (_, index) => `<th>第${index}列</th>`).join("")}</tr><tr>${"<td>很长的内容</td>".repeat(9)}</tr></table>` +
          `<pre><code>fn main() {\n    println!("a very long line of code that does not fit on the screen of a phone, so it must wrap or scroll");\n}</code></pre>` +
          `<p class="box">有底色的段落。</p>${paragraphs(diary, 3)}`,
      },
      "text/three.xhtml": {
        title: "Down the Rabbit-Hole",
        body: `<h1 lang="en">Down the Rabbit-Hole</h1><div lang="en">${paragraphs(alice, 6)}<p id="rabbit">Oh dear! Oh dear! I shall be late!</p>${paragraphs(alice, 2)}</div>`,
      },
    },
    files: { "images/cover.png": png(300, 420), "images/wide.png": png(1600, 500) },
  });
}

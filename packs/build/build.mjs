#!/usr/bin/env node
// Builds packs/<id>/book.epub from packs/build/<id>/. The same input always gives the same bytes.
//
// node packs/build/build.mjs [id...]
//
// Source text, one block between blank lines:
//   "# "  chapter title       "## " section title     "> " quoted block
//   "@ "  date or signature   "~ "  verse, one line of the poem per line
//   "***" a break             _word_ emphasis         other blocks are paragraphs
import fs from "node:fs";
import path from "node:path";
import { zip } from "./lib.mjs";

const here = import.meta.dirname;
const ids = process.argv.length > 2 ? process.argv.slice(2) : ["nahan", "alice", "sunzi"];

const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inline = (text) => escape(text).replace(/_([^_]+)_/g, "<em>$1</em>");
const bare = (text) => escape(text.replace(/_/g, ""));

function page(lang, title, body) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}" xml:lang="${lang}">
<head>
<title>${bare(title)}</title>
<link rel="stylesheet" type="text/css" href="../style.css"/>
</head>
<body>
${body}
</body>
</html>
`;
}

// Turns one source file into a title, a list of sections and XHTML.
function chapter(source, lang, type) {
  const sections = [];
  let title = "";
  const blocks = source.trim().split(/\n{2,}/).map((block) => {
    if (block.startsWith("## ")) {
      const id = `s${sections.length + 1}`;
      sections.push({ id, title: block.slice(3) });
      return `<h2 id="${id}">${inline(block.slice(3))}</h2>`;
    }
    if (block.startsWith("# ")) {
      title = block.slice(2);
      return `<h1>${inline(title)}</h1>`;
    }
    if (block === "***") return "<hr/>";
    if (block.startsWith("> ")) return `<blockquote><p>${inline(block.slice(2))}</p></blockquote>`;
    if (block.startsWith("@ ")) return `<p class="sign">${inline(block.slice(2))}</p>`;
    if (block.startsWith("~ ")) {
      const lines = block.split("\n").map((line) => {
        const text = line.replace(/^~ ?/, "");
        const indent = Math.min(3, Math.floor(text.search(/\S/) / 2));
        return indent > 0 ? `<span class="in${indent}">${inline(text.trim())}</span>` : inline(text);
      });
      return `<p class="verse">${lines.join("<br/>\n")}</p>`;
    }
    if (block.includes("\n")) throw new Error(`paragraph with a line break: ${block.slice(0, 60)}`);
    return `<p>${inline(block)}</p>`;
  });
  return { title, sections, xhtml: page(lang, title, `<section epub:type="${type}">\n${blocks.join("\n")}\n</section>`) };
}

function build(id) {
  const dir = path.join(here, id);
  const book = JSON.parse(fs.readFileSync(path.join(dir, "book.json"), "utf8"));
  const names = fs.readdirSync(path.join(dir, "text")).filter((name) => /^ch\d\d\.txt$/.test(name)).sort();
  const chapters = [...names, "about.txt"].map((name) => {
    const unit = name.replace(".txt", "");
    const type = unit === "about" ? "colophon" : unit === book.preface ? "preface" : "chapter";
    return { unit, ...chapter(fs.readFileSync(path.join(dir, "text", name), "utf8"), book.language, type) };
  });
  const contents = book.language.startsWith("zh") ? "目录" : "Contents";
  const nested = (item) => (book.sectionsInContents?.includes(item.unit) ? item.sections : []);

  const nav = chapters.map((item) => {
    const inner = nested(item).map((section) => `<li><a href="text/${item.unit}.xhtml#${section.id}">${bare(section.title)}</a></li>`).join("\n");
    return `<li><a href="text/${item.unit}.xhtml">${bare(item.title)}</a>${inner && `\n<ol>\n${inner}\n</ol>\n`}</li>`;
  }).join("\n");

  let order = 0;
  const point = (title, href, inner = "") => {
    order += 1;
    return `<navPoint id="n${order}" playOrder="${order}"><navLabel><text>${bare(title)}</text></navLabel><content src="${href}"/>${inner}</navPoint>`;
  };
  const ncx = chapters.map((item) => {
    const own = order;
    order += 1;
    const inner = nested(item).map((section) => point(section.title, `text/${item.unit}.xhtml#${section.id}`)).join("");
    const last = order;
    order = own;
    const result = point(item.title, `text/${item.unit}.xhtml`, inner);
    order = last;
    return result;
  }).join("\n");

  const files = [
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`],
    ["OEBPS/content.opf", `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" xml:lang="${book.language}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">${book.identifier}</dc:identifier>
<dc:title>${escape(book.title)}</dc:title>
<dc:creator id="author">${escape(book.author)}</dc:creator>
<meta refines="#author" property="role" scheme="marc:relators">aut</meta>
<dc:language>${book.language}</dc:language>
<dc:description>${escape(book.description)}</dc:description>
<dc:source>${escape(book.source)}</dc:source>
<dc:rights>${escape(book.rights)}</dc:rights>
<meta property="dcterms:modified">${book.modified}</meta>
<meta name="cover" content="cover"/>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="style" href="style.css" media-type="text/css"/>
<item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
${chapters.map((item) => `<item id="${item.unit}" href="text/${item.unit}.xhtml" media-type="application/xhtml+xml"/>`).join("\n")}
</manifest>
<spine toc="ncx">
${chapters.map((item) => `<itemref idref="${item.unit}"/>`).join("\n")}
</spine>
</package>
`],
    ["OEBPS/nav.xhtml", page(book.language, contents, `<nav epub:type="toc" id="toc">\n<h1>${contents}</h1>\n<ol>\n${nav}\n</ol>\n</nav>`).replace("../style.css", "style.css")],
    ["OEBPS/toc.ncx", `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="${book.language}">
<head><meta name="dtb:uid" content="${book.identifier}"/><meta name="dtb:depth" content="${book.sectionsInContents ? 2 : 1}"/></head>
<docTitle><text>${escape(book.title)}</text></docTitle>
<navMap>
${ncx}
</navMap>
</ncx>
`],
    ["OEBPS/style.css", fs.readFileSync(path.join(here, "style.css"))],
    ["OEBPS/images/cover.png", fs.readFileSync(path.join(dir, "cover.png"))],
    ...chapters.map((item) => [`OEBPS/text/${item.unit}.xhtml`, item.xhtml]),
  ];
  const target = path.join(here, "..", id);
  fs.mkdirSync(target, { recursive: true });
  const epub = zip(files);
  fs.writeFileSync(path.join(target, "book.epub"), epub);
  console.log(`${id}: ${chapters.length} pages, ${epub.length} bytes`);
}

for (const id of ids) build(id);

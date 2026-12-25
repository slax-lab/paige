"""Writes the books and the packs for tests. All texts here are our own.
Usage: python3 tests/fixtures/packs/build.py"""

import json
import zipfile
from html import escape
from pathlib import Path

HERE = Path(__file__).parent


def choice(id, question, options, answer, explanation, quote):
    return dict(id=id, type="choice", question=question, options=options, answer=answer, explanation=explanation, quote=quote)


def opened(id, question, answer, explanation, quote):
    return dict(id=id, type="open", question=question, answer=answer, explanation=explanation, quote=quote)


SNAIL = dict(
    id="test-snail", title="蜗牛过桥", author="测试作者", language="zh", start="c2",
    chapters=[
        dict(
            id="c1", title="一 出门",
            units=[["清早下了雨，石板路很亮。蜗牛从墙根出来，要去桥那边看菜园。",
                    "墙上的蚂蚁问它几时能到。蜗牛说：“走到的时候就到了。”"]],
            recap="",
            ideas=[("目的地", "蜗牛一开始就知道要去哪里。", "要去桥那边看菜园"),
                   ("不赶时间", "它不用钟点来回答蚂蚁。", "走到的时候就到了")],
            exercises=[
                choice("test-snail-c1-1", "蜗牛要去哪里？", ["井边", "桥那边的菜园", "屋顶", "蚂蚁家"], 1, "第一段写明它要去看菜园。", "要去桥那边看菜园"),
                choice("test-snail-c1-2", "清早的天气怎么样？", ["下过雨", "下雪", "刮大风", "很热"], 0, "石板路很亮，因为下过雨。", "清早下了雨"),
                opened("test-snail-c1-3", "蜗牛怎样回答蚂蚁？", "走到的时候就到了。", "它不说时间，只说会走到。", "走到的时候就到了"),
            ]),
        dict(
            id="c2", title="二 上桥",
            units=[["桥是木头的，中间有一道缝。风从缝里吹上来，蜗牛缩进壳里，等风停了再走。",
                    "它量了量，缝比壳窄，于是贴着边慢慢过去。" + "桥下的水一直在响。" * 60],
                   ["过了缝，太阳出来了。蜗牛在桥心留下一条银线，回头看，线是弯的，可是没有断。"]],
            recap="雨后的清早，蜗牛离开墙根，要去桥那边看菜园。蚂蚁问它几时到，它说走到的时候就到了。",
            ideas=[("先停再走", "起风时停下，不等于放弃。", "等风停了再走"),
                   ("弯而不断", "银线记录了它走过的路。", "线是弯的，可是没有断")],
            exercises=[
                choice("test-snail-c2-1", "起风时蜗牛做了什么？", ["往回走", "跳下桥", "缩进壳里等", "叫蚂蚁来"], 2, "它等风停了再走。", "蜗牛缩进壳里"),
                choice("test-snail-c2-2", "蜗牛为什么能过缝？", ["缝比壳窄", "有人搭了板", "它会飞", "缝不见了"], 0, "它先量，再贴着边过去。", "缝比壳窄"),
                opened("test-snail-c2-3", "银线说明了什么？", "路有弯，但是它一直没有停在半路。", "看“弯”和“没有断”两个词。", "线是弯的，可是没有断"),
            ]),
        dict(
            id="c3", title="三 菜园",
            units=[["菜园里的露水还没有干。蜗牛找到一片菜叶，在背面睡着了。", "醒来的时候，它的壳比早上宽了一点点。"]],
            recap="蜗牛在桥上遇到风和一道缝。它等风停，量过宽窄，贴着边过了缝，在桥心留下一条弯的银线。",
            ideas=[("到达", "它在菜叶背面休息。", "在背面睡着了"), ("长大", "变化很小，但是看得见。", "壳比早上宽了一点点")],
            exercises=[
                choice("test-snail-c3-1", "蜗牛睡在哪里？", ["桥心", "井里", "墙根", "菜叶背面"], 3, "它找到一片菜叶。", "在背面睡着了"),
                choice("test-snail-c3-2", "醒来后什么变了？", ["天黑了", "壳宽了一点", "桥断了", "菜没了"], 1, "壳长得很慢。", "壳比早上宽了一点点"),
                opened("test-snail-c3-3", "壳变宽可以怎样理解？", "走过的路让它长大了一点。", "把这一句和前两章放在一起读。", "壳比早上宽了一点点"),
            ]),
    ])

BOAT = dict(
    id="test-boat", title="The Paper Boat", author="Test Author", language="en", start="b1",
    chapters=[
        dict(
            id="b1", title="1. The Fold",
            units=[["Ada folded a letter into a boat and set it on the stream.", "It turned twice and then found the current."]],
            recap="",
            ideas=[("A new use", "The letter becomes a boat.", "folded a letter into a boat"),
                   ("The current", "The boat needs a moment.", "then found the current")],
            exercises=[
                choice("test-boat-b1-1", "What was the boat before?", ["A map", "A letter", "A hat", "A bill"], 1, "The first sentence tells it.", "folded a letter into a boat"),
                choice("test-boat-b1-2", "How often did it turn?", ["Twice", "Once", "Never", "Ten times"], 0, "It turned two times.", "It turned twice"),
                opened("test-boat-b1-3", "What moved the boat?", "The current of the stream.", "The boat had no sail.", "found the current"),
            ]),
        dict(
            id="b2", title="2. The Mill",
            units=[["At the mill the water was slow. The miller lifted the boat out and read it.", "He sent an answer in a bottle."]],
            recap="Ada folded a letter into a boat and set it on the stream.",
            ideas=[("A reader", "The letter finds a reader.", "read it"), ("An answer", "The miller writes back.", "sent an answer in a bottle")],
            exercises=[
                choice("test-boat-b2-1", "Who read the letter?", ["Ada", "A fish", "The miller", "Nobody"], 2, "He lifted the boat out.", "The miller lifted the boat out"),
                choice("test-boat-b2-2", "How did he answer?", ["By phone", "By bird", "Not at all", "In a bottle"], 3, "See the last sentence.", "in a bottle"),
                opened("test-boat-b2-3", "Why could he catch the boat?", "The water was slow there.", "Look at the first sentence.", "the water was slow"),
            ]),
    ])


def page(title, body, language):
    return (f'<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="{language}">'
            f"<head><title>{escape(title)}</title></head><body>{body}</body></html>")


def build(book):
    language = book["language"]
    units, toc, chapters = [], [], []
    for chapter in book["chapters"]:
        names = []
        for number, paragraphs in enumerate(chapter["units"]):
            name = f"text/{chapter['id']}-{number + 1}.xhtml"
            heading = f"<h1>{escape(chapter['title'])}</h1>" if number == 0 else ""
            body = heading + "".join(f"<p>{escape(text)}</p>" for text in paragraphs)
            units.append((name, page(chapter["title"], body, language)))
            names.append(name)
        toc.append(f'<li><a href="{names[0]}">{escape(chapter["title"])}</a></li>')
        ideas = [dict(title=title, text=text, quote=quote) for title, text, quote in chapter["ideas"]]
        chapters.append(dict(id=chapter["id"], title=chapter["title"], units=names, recap=chapter["recap"],
                             ideas=ideas, exercises=chapter["exercises"]))
    pack = dict(id=book["id"], title=book["title"], author=book["author"], language=language, version=1,
                source="Our own text for tests.", startChapter=book["start"], chapters=chapters)

    items = "".join(f'<item id="u{i}" href="{name}" media-type="application/xhtml+xml"/>' for i, (name, _) in enumerate(units))
    spine = "".join(f'<itemref idref="u{i}"/>' for i in range(len(units)))
    package = (f'<?xml version="1.0" encoding="UTF-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">'
               f'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">{book["id"]}</dc:identifier>'
               f'<dc:title>{escape(book["title"])}</dc:title><dc:creator>{escape(book["author"])}</dc:creator><dc:language>{language}</dc:language>'
               f'<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>'
               f'<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>{items}</manifest>'
               f"<spine>{spine}</spine></package>")
    nav = (f'<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
           f'<head><title>toc</title></head><body><nav epub:type="toc"><ol>{"".join(toc)}</ol></nav></body></html>')
    container = ('<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
                 '<rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')

    directory = HERE / book["id"]
    directory.mkdir(exist_ok=True)
    (directory / "pack.json").write_text(json.dumps(pack, ensure_ascii=False, indent=2) + "\n")
    # Fixed dates and no compression, so the same text gives the same file and the same book ID.
    with zipfile.ZipFile(directory / "book.epub", "w") as epub:
        files = [("mimetype", "application/epub+zip"), ("META-INF/container.xml", container),
                 ("OEBPS/package.opf", package), ("OEBPS/nav.xhtml", nav)]
        for name, text in files + [(f"OEBPS/{name}", text) for name, text in units]:
            epub.writestr(zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0)), text)


for item in (SNAIL, BOAT):
    build(item)

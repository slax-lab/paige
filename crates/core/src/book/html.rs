//! Turns a chapter into clean HTML and plain text.
//!
//! 1. Parse the chapter with the HTML algorithm of browsers. Real books are often not valid XHTML.
//! 2. Write new HTML that contains only allowed elements and attributes. All other content stays out.
//! 3. Parse the new HTML in the same way as `element.innerHTML = html` in the interface, and take the text from that tree.
//!    Therefore the text is the same in Rust and in the browser. See docs/spec.md section 3.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

use html5ever::buffer_queue::BufferQueue;
use html5ever::interface::{ElemName, ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts};
use html5ever::tree_builder::{TreeBuilder, TreeBuilderOpts};
use html5ever::{Attribute, LocalName, Namespace, QualName, ns};

use super::archive::{resolve, scheme};
use super::css;

/// The parser compares each new element with all open elements. This limit keeps hostile files fast.
const MAX_OPEN: usize = 400;
/// Browsers change the tree at 512 levels. The clean HTML stays far below that.
const MAX_DEPTH: usize = 100;

/// The elements that the HTML algorithm opens again in the next paragraph when the file does not close them.
const FORMATTING: &[&str] = &[
    "a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u",
];
/// A chapter can have this many of such copies, and four more for each of its own elements.
const MAX_COPIES: usize = 1000;
/// The bytes of attributes in such copies, and four times the bytes of its own attributes.
const MAX_COPIED_ATTRIBUTES: usize = 8 * 1024 * 1024;
/// The parts of the tree that one chapter can have: elements, texts and comments. The rest of the chapter is plain text.
/// The largest chapter in the books of the content packs has about 1000 parts.
/// Tests use a small limit, because they are not optimized.
pub const MAX_NODES: usize = if cfg!(test) { 50_000 } else { 500_000 };
/// The bytes that the attributes of one chapter can have, together with their names and their copies.
const MAX_ATTRIBUTES: usize = super::archive::MAX_TEXT as usize;

// ---- The tree ----

#[derive(Debug)]
pub struct Name(QualName);

impl ElemName for Name {
    fn ns(&self) -> &Namespace {
        &self.0.ns
    }

    fn local_name(&self) -> &LocalName {
        &self.0.local
    }
}

enum Data {
    /// The document, or something without a meaning for a reader.
    Other,
    Element(QualName, Vec<Attribute>),
    Text(StrTendril),
}

struct Item {
    parent: Option<usize>,
    children: Vec<usize>,
    depth: usize,
    data: Data,
}

pub struct Tree(Vec<Item>);

struct Sink {
    items: RefCell<Vec<Item>>,
    /// The number of open elements, as far as the sink can see it.
    depth: Cell<usize>,
    /// The number of elements that the parser made.
    made: Cell<usize>,
    /// The bytes of their attributes.
    attributes: Cell<usize>,
}

impl Sink {
    fn new() -> Self {
        let sink = Self {
            items: RefCell::default(),
            depth: Cell::new(0),
            made: Cell::new(0),
            attributes: Cell::new(0),
        };
        sink.add(Data::Other);
        sink
    }

    fn add(&self, data: Data) -> usize {
        let mut items = self.items.borrow_mut();
        items.push(Item {
            parent: None,
            children: Vec::new(),
            depth: 0,
            data,
        });
        items.len() - 1
    }

    fn insert(&self, parent: usize, index: usize, child: NodeOrText<usize>) {
        let mut items = self.items.borrow_mut();
        let child = match child {
            NodeOrText::AppendNode(child) => {
                detach(&mut items, child);
                child
            }
            NodeOrText::AppendText(text) => {
                let before = index.checked_sub(1).map(|index| items[parent].children[index]);
                if let Some(Data::Text(start)) = before.map(|before| &mut items[before].data) {
                    start.push_tendril(&text);
                    return;
                }
                items.push(Item {
                    parent: None,
                    children: Vec::new(),
                    depth: 0,
                    data: Data::Text(text),
                });
                items.len() - 1
            }
        };
        let index = index.min(items[parent].children.len());
        items[parent].children.insert(index, child);
        items[child].parent = Some(parent);
        items[child].depth = items[parent].depth + 1;
        if matches!(items[child].data, Data::Element(..)) {
            self.depth.set(items[child].depth);
        }
    }
}

/// The memory of attributes. An attribute without a value is not free.
fn memory(attributes: &[Attribute]) -> usize {
    let one = |attribute: &Attribute| size_of::<Attribute>() + attribute.name.local.len() + attribute.value.len();
    attributes.iter().map(one).sum()
}

fn detach(items: &mut [Item], node: usize) {
    if let Some(parent) = items[node].parent.take() {
        items[parent].children.retain(|child| *child != node);
    }
}

impl TreeSink for Sink {
    type Handle = usize;
    type Output = Tree;
    type ElemName<'a> = Name;

    fn finish(self) -> Tree {
        Tree(self.items.into_inner())
    }

    fn parse_error(&self, _: Cow<'static, str>) {}

    fn get_document(&self) -> usize {
        0
    }

    fn elem_name(&self, target: &usize) -> Name {
        match &self.items.borrow()[*target].data {
            Data::Element(name, _) => Name(name.clone()),
            _ => Name(QualName::new(None, ns!(), LocalName::from(""))),
        }
    }

    fn create_element(&self, name: QualName, attributes: Vec<Attribute>, _: ElementFlags) -> usize {
        self.made.set(self.made.get() + 1);
        self.attributes.set(self.attributes.get() + memory(&attributes));
        self.add(Data::Element(name, attributes))
    }

    fn create_comment(&self, _: StrTendril) -> usize {
        self.add(Data::Other)
    }

    fn create_pi(&self, _: StrTendril, _: StrTendril) -> usize {
        self.add(Data::Other)
    }

    fn append(&self, parent: &usize, child: NodeOrText<usize>) {
        let end = self.items.borrow()[*parent].children.len();
        self.insert(*parent, end, child);
    }

    fn append_based_on_parent_node(&self, element: &usize, previous: &usize, child: NodeOrText<usize>) {
        if self.items.borrow()[*element].parent.is_some() {
            self.append_before_sibling(element, child);
        } else {
            self.append(previous, child);
        }
    }

    fn append_doctype_to_document(&self, _: StrTendril, _: StrTendril, _: StrTendril) {}

    fn pop(&self, node: &usize) {
        self.depth.set(self.items.borrow()[*node].depth.saturating_sub(1));
    }

    fn get_template_contents(&self, target: &usize) -> usize {
        *target
    }

    fn same_node(&self, a: &usize, b: &usize) -> bool {
        a == b
    }

    fn set_quirks_mode(&self, _: QuirksMode) {}

    fn append_before_sibling(&self, sibling: &usize, new: NodeOrText<usize>) {
        if let NodeOrText::AppendNode(node) = &new {
            detach(&mut self.items.borrow_mut(), *node);
        }
        let position = {
            let items = self.items.borrow();
            items[*sibling].parent.and_then(|parent| {
                let index = items[parent].children.iter().rposition(|child| child == sibling)?;
                Some((parent, index))
            })
        };
        if let Some((parent, index)) = position {
            self.insert(parent, index, new);
        }
    }

    fn add_attrs_if_missing(&self, target: &usize, new: Vec<Attribute>) {
        if let Data::Element(_, attributes) = &mut self.items.borrow_mut()[*target].data {
            for attribute in new {
                if !attributes.iter().any(|old| old.name == attribute.name) {
                    attributes.push(attribute);
                }
            }
        }
    }

    fn remove_from_parent(&self, target: &usize) {
        detach(&mut self.items.borrow_mut(), *target);
    }

    fn reparent_children(&self, node: &usize, new_parent: &usize) {
        let mut items = self.items.borrow_mut();
        let children = std::mem::take(&mut items[*node].children);
        let depth = items[*new_parent].depth + 1;
        for child in &children {
            items[*child].parent = Some(*new_parent);
            items[*child].depth = depth;
        }
        items[*new_parent].children.extend(children);
    }
}

/// XHTML closes elements with `<a id="x"/>`. The HTML algorithm ignores the slash, so this adds an end tag.
///
/// It also stops files that multiply themselves. One thousand unclosed `<b>` elements with different IDs make one million
/// elements. After the limit, such elements close, and the rest of the chapter keeps its text without them.
/// `MAX_NODES` and `MAX_ATTRIBUTES` are for all other files that become too large.
struct Xhtml {
    builder: TreeBuilder<usize, Sink>,
    /// The number of start tags in the file.
    tags: Cell<usize>,
    /// The bytes of their attributes.
    attributes: Cell<usize>,
    /// The start tags of the formatting elements. End tags do not count, because the parser can ignore them.
    started: RefCell<HashMap<LocalName, usize>>,
    /// The number of copies that the parser can still make.
    limit: Cell<usize>,
    /// The bytes of attributes that these copies can still have.
    attribute_limit: Cell<usize>,
    /// Formatting elements stay out from now on.
    plain: Cell<bool>,
    max_nodes: usize,
    /// The parser waits for the end tag of an element with raw text, for example `style`.
    raw: Cell<bool>,
    /// The text after the absolute limit.
    rest: RefCell<Option<StrTendril>>,
}

impl Xhtml {
    fn new(builder: TreeBuilder<usize, Sink>, max_nodes: usize) -> Self {
        Self {
            builder,
            tags: Cell::new(0),
            attributes: Cell::new(0),
            started: RefCell::default(),
            limit: Cell::new(MAX_COPIES),
            attribute_limit: Cell::new(MAX_COPIED_ATTRIBUTES),
            plain: Cell::new(false),
            max_nodes,
            raw: Cell::new(false),
            rest: RefCell::new(None),
        }
    }

    /// After the absolute limit, keeps only the text of the chapter, and does not use the parser again.
    fn keep_text(&self, token: &Token) -> bool {
        let sink = &self.builder.sink;
        let full = sink.items.borrow().len() >= self.max_nodes || sink.attributes.get() > MAX_ATTRIBUTES;
        let mut rest = self.rest.borrow_mut();
        if rest.is_none() && (!full || self.raw.get()) {
            return false;
        }
        let rest = rest.get_or_insert_default();
        match token {
            Token::CharacterTokens(text) => rest.push_tendril(text),
            Token::TagToken(tag) if is_block(&tag.name) || &*tag.name == "br" => rest.push_char('\n'),
            _ => {}
        }
        !matches!(token, Token::EOFToken)
    }

    fn close_formatting(&self, line: u64) {
        let copies = self.builder.sink.made.get().saturating_sub(self.tags.get());
        let attributes = self.builder.sink.attributes.get().saturating_sub(self.attributes.get());
        if copies <= self.limit.get() + 4 * self.tags.get()
            && attributes <= self.attribute_limit.get() + 4 * self.attributes.get()
        {
            return;
        }
        self.plain.set(true);
        self.limit.set(copies + MAX_COPIES);
        self.attribute_limit.set(attributes + MAX_COPIED_ATTRIBUTES);
        // An end tag has no effect outside a table cell if the element started in it, so the list stays for the next time.
        for (name, count) in self.started.borrow().iter() {
            for _ in 0..(*count).min(2000) {
                let _ = self.builder.process_token(Token::TagToken(end_tag(name.clone())), line);
            }
        }
    }
}

fn end_tag(name: LocalName) -> Tag {
    Tag {
        kind: TagKind::EndTag,
        self_closing: false,
        attrs: Vec::new(),
        name,
        had_duplicate_attributes: false,
    }
}

const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
];

impl TokenSink for Xhtml {
    type Handle = usize;

    fn process_token(&self, token: Token, line: u64) -> TokenSinkResult<usize> {
        if self.keep_text(&token) {
            return TokenSinkResult::Continue;
        }
        let mut end = None;
        if let Token::TagToken(tag) = &token {
            self.raw.set(false);
            if tag.kind == TagKind::StartTag {
                let formatting = FORMATTING.contains(&&*tag.name);
                let void = VOID.contains(&&*tag.name);
                if formatting && self.plain.get() || !void && self.builder.sink.depth.get() > MAX_OPEN {
                    return TokenSinkResult::Continue;
                }
                self.tags.set(self.tags.get() + 1);
                self.attributes.set(self.attributes.get() + memory(&tag.attrs));
                if tag.self_closing && !void {
                    end = Some(end_tag(tag.name.clone()));
                } else if formatting {
                    *self.started.borrow_mut().entry(tag.name.clone()).or_default() += 1;
                }
            }
        }
        let result = self.builder.process_token(token, line);
        self.close_formatting(line);
        match end {
            Some(end) => {
                // The element is closed, so the tokenizer must not look for its raw text.
                let _ = self.builder.process_token(Token::TagToken(end), line);
                TokenSinkResult::Continue
            }
            None => {
                if matches!(result, TokenSinkResult::RawData(_)) {
                    self.raw.set(true);
                }
                result
            }
        }
    }

    fn end(&self) {
        self.builder.end();
    }

    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.builder.adjusted_current_node_present_but_not_in_html_namespace()
    }
}

fn run(builder: TreeBuilder<usize, Sink>, text: &str, max_nodes: usize) -> Tree {
    let tokenizer = Tokenizer::new(Xhtml::new(builder, max_nodes), TokenizerOpts::default());
    let input = BufferQueue::default();
    input.push_back(StrTendril::from(text));
    // `Done` means that the input is empty. Other results stop at a script or an encoding label. Continue after them.
    while !matches!(tokenizer.feed(&input), html5ever::TokenizerResult::Done) {}
    tokenizer.end();
    let rest = tokenizer.sink.rest.into_inner();
    let mut tree = tokenizer.sink.builder.sink.finish();
    if let Some(rest) = rest {
        let body = tree.find(0, "body").unwrap_or(0);
        let node = tree.0.len();
        tree.0.push(Item {
            parent: Some(body),
            children: Vec::new(),
            depth: tree.0[body].depth + 1,
            data: Data::Text(rest),
        });
        tree.0[body].children.push(node);
    }
    tree
}

fn options() -> TreeBuilderOpts {
    TreeBuilderOpts {
        scripting_enabled: false,
        ..TreeBuilderOpts::default()
    }
}

pub fn parse(text: &str) -> Tree {
    run(TreeBuilder::new(Sink::new(), options()), &prepare(text), MAX_NODES)
}

/// Parses in the same way as `div.innerHTML = html`.
fn parse_fragment(html: &str) -> Tree {
    let sink = Sink::new();
    let context = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("div")),
        Vec::new(),
        ElementFlags::default(),
    );
    // Clean HTML stays below the limit, so that the text is the same as in the browser.
    run(
        TreeBuilder::new_for_fragment(sink, context, None, options()),
        html,
        2 * MAX_NODES,
    )
}

/// Replaces the parts of XML that the HTML algorithm does not know: entity definitions and CDATA.
fn prepare(text: &str) -> Cow<'_, str> {
    let mut text = Cow::Borrowed(text);
    let head = text.find("<!DOCTYPE").and_then(|start| {
        let subset = start + text[start..].find(['[', '>'])?;
        let end = subset + text[subset..].starts_with('[').then(|| text[subset..].find("]>"))?? + 2;
        Some((start, subset, end))
    });
    if let Some((start, subset, end)) = head {
        let entities = entities(&text[subset..end]);
        let mut rest = text[end..].to_string();
        for (name, value) in entities {
            // The limit stops files that grow without end.
            if rest.matches(&name).count() * value.len() < 1024 * 1024 {
                rest = rest.replace(&name, &value);
            }
        }
        text = Cow::Owned(format!("{}<!DOCTYPE html>{rest}", &text[..start]));
    }
    if !text.contains("<![CDATA[") {
        return text;
    }
    let mut clean = String::with_capacity(text.len());
    let mut rest = &*text;
    while let Some((before, after)) = rest.split_once("<![CDATA[") {
        clean.push_str(before);
        let (content, after) = after.split_once("]]>").unwrap_or((after, ""));
        escape(&mut clean, content);
        rest = after;
    }
    clean.push_str(rest);
    Cow::Owned(clean)
}

fn entities(subset: &str) -> Vec<(String, String)> {
    subset
        .split("<!ENTITY")
        .skip(1)
        .take(100)
        .filter_map(|part| {
            let (name, rest) = part.trim_start().split_once(char::is_whitespace)?;
            let rest = rest.trim_start();
            let quote = rest.chars().next().filter(|quote| matches!(quote, '"' | '\''))?;
            let value = rest[1..].split_once(quote)?.0;
            Some((format!("&{name};"), value.to_string()))
        })
        .collect()
}

pub fn escape(out: &mut String, text: &str) {
    for character in text.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            // Browsers change a carriage return in HTML into a line feed.
            '\r' => out.push('\n'),
            '\0' => {}
            _ => out.push(character),
        }
    }
}

impl Tree {
    fn name(&self, node: usize) -> Option<(&str, bool)> {
        match &self.0[node].data {
            Data::Element(name, _) => Some((&name.local, name.ns == ns!(html))),
            _ => None,
        }
    }

    /// Finds an attribute by its name without a prefix that the parser knows, for example `href` for `xlink:href`.
    pub fn attribute(&self, node: usize, name: &str) -> Option<&str> {
        match &self.0[node].data {
            Data::Element(_, attributes) => attributes
                .iter()
                .find(|attribute| &*attribute.name.local == name)
                .map(|attribute| &*attribute.value),
            _ => None,
        }
    }

    pub fn children(&self, node: usize) -> &[usize] {
        &self.0[node].children
    }

    pub fn is(&self, node: usize, name: &str) -> bool {
        self.name(node).is_some_and(|(found, _)| found == name)
    }

    /// Returns the nodes below `node` in document order.
    pub fn below(&self, node: usize) -> impl Iterator<Item = usize> + '_ {
        let mut stack: Vec<usize> = self.children(node).iter().rev().copied().collect();
        std::iter::from_fn(move || {
            let next = stack.pop()?;
            stack.extend(self.children(next).iter().rev());
            Some(next)
        })
    }

    pub fn find(&self, node: usize, name: &str) -> Option<usize> {
        self.below(node).find(|child| self.is(*child, name))
    }

    pub fn text(&self, node: usize) -> String {
        let mut text = String::new();
        for child in self.below(node) {
            if let Data::Text(part) = &self.0[child].data {
                text.push_str(part);
            }
        }
        text
    }
}

/// Returns the text of an HTML snippet, for example of a description, with single spaces.
pub fn plain(html: &str) -> String {
    let tree = parse(html);
    let mut text = String::new();
    for node in tree.below(0) {
        match &tree.0[node].data {
            Data::Text(part) => text.push_str(part),
            _ if tree.name(node).is_some_and(|(name, _)| is_block(name) || name == "br") => text.push(' '),
            _ => {}
        }
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---- Clean HTML ----

/// An address that the book module fills in when the interface asks for the unit.
#[derive(Debug, PartialEq)]
pub enum Slot {
    Link { path: String, fragment: Option<String> },
    Image { path: String },
}

#[derive(Debug, PartialEq)]
pub enum Style {
    File(String),
    Text(String),
}

/// One chapter.
#[derive(Debug, Default)]
pub struct Unit {
    pub html: String,
    /// The slots and their byte positions in `html`.
    pub slots: Vec<(usize, Slot)>,
    pub styles: Vec<Style>,
    pub language: Option<String>,
    pub text: String,
    /// The UTF-16 length of `text`.
    pub length: u32,
    /// From this UTF-16 offset to the end of the file, there is nothing to see.
    pub end: u32,
    /// The UTF-16 offsets of the elements with an ID.
    pub anchors: HashMap<String, u32>,
    /// The UTF-16 offsets where a block starts or ends. A search does not join words over them.
    pub breaks: Vec<u32>,
    /// The first heading.
    pub heading: Option<String>,
}

impl Unit {
    /// The memory that the chapter needs, as far as a file can make it grow.
    pub fn size(&self) -> usize {
        let slots = self.slots.iter().map(|(_, slot)| match slot {
            Slot::Link { path, fragment } => path.len() + fragment.as_ref().map_or(0, String::len),
            Slot::Image { path } => path.len(),
        });
        self.html.len() + slots.sum::<usize>()
    }
}

/// What the writer does with an HTML element.
enum Rule {
    /// Writes the element with this name.
    Keep(&'static str),
    /// Writes only its content.
    Unwrap,
    /// Leaves it out with its content.
    Drop,
}

macro_rules! html_rules {
    ($name:expr; $($keep:literal)*) => {
        match $name {
            $($keep => Rule::Keep($keep),)*
            "font" => Rule::Keep("span"),
            "details" | "summary" | "dialog" | "main" | "hgroup" | "fieldset" | "legend" => Rule::Keep("div"),
            "strike" => Rule::Keep("s"),
            "script" | "style" | "template" | "title" | "iframe" | "embed" | "applet" | "audio" | "video" | "canvas"
            | "select" | "textarea" | "input" | "progress" | "meter" | "noembed" | "noframes" | "xmp" | "plaintext"
            | "head" | "map" => Rule::Drop,
            _ => Rule::Unwrap,
        }
    };
}

fn html_rule(name: &str) -> Rule {
    html_rules!(name;
        "a" "abbr" "address" "article" "aside" "b" "bdi" "bdo" "big" "blockquote" "br" "caption" "center" "cite" "code"
        "col" "colgroup" "dd" "del" "dfn" "div" "dl" "dt" "em" "figcaption" "figure" "footer" "h1" "h2" "h3" "h4" "h5"
        "h6" "header" "hr" "i" "img" "ins" "kbd" "li" "mark" "nav" "ol" "p" "pre" "q" "rb" "rp" "rt" "rtc" "ruby" "s"
        "samp" "section" "small" "span" "strong" "sub" "sup" "table" "tbody" "td" "tfoot" "th" "thead" "time" "tr" "tt"
        "u" "ul" "var" "wbr")
}

/// Drawings and formulas. No element here can contain raw text, styles or scripts.
const FOREIGN: &[&str] = &[
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "text",
    "tspan",
    "image",
    "linearGradient",
    "radialGradient",
    "stop",
    "clipPath",
    "mask",
    "pattern",
    "marker", //
    "math",
    "mi",
    "mn",
    "mo",
    "ms",
    "mtext",
    "mspace",
    "mrow",
    "mfrac",
    "msqrt",
    "mroot",
    "mstyle",
    "merror",
    "mpadded",
    "mphantom",
    "mfenced",
    "menclose",
    "msub",
    "msup",
    "msubsup",
    "munder",
    "mover",
    "munderover",
    "mmultiscripts",
    "mprescripts",
    "none",
    "mtable",
    "mtr",
    "mlabeledtr",
    "mtd",
];

pub const FOREIGN_ATTRIBUTES: &[&str] = &[
    "viewBox",
    "preserveAspectRatio",
    "width",
    "height",
    "x",
    "y",
    "x1",
    "x2",
    "y1",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "d",
    "points",
    "dx",
    "dy",
    "transform",
    "fill",
    "fill-rule",
    "fill-opacity",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-miterlimit",
    "stroke-opacity",
    "opacity",
    "font-size",
    "font-weight",
    "font-style",
    "font-family",
    "text-anchor",
    "dominant-baseline",
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientUnits",
    "gradientTransform",
    "clip-path",
    "clip-rule",
    "clipPathUnits",
    "mask",
    "patternUnits",
    "refX",
    "refY",
    "orient",
    "markerWidth",
    "markerHeight",
    "marker-start",
    "marker-mid",
    "marker-end", //
    "display",
    "mathvariant",
    "displaystyle",
    "scriptlevel",
    "stretchy",
    "fence",
    "separator",
    "accent",
    "accentunder",
    "form",
    "lspace",
    "rspace",
    "minsize",
    "maxsize",
    "movablelimits",
    "largeop",
    "symmetric",
    "linethickness",
    "columnalign",
    "rowalign",
    "columnspacing",
    "rowspacing",
    "columnlines",
    "rowlines",
    "columnspan",
    "rowspan",
    "frame",
    "notation",
    "open",
    "close",
    "separators",
];

pub fn is_block(name: &str) -> bool {
    matches!(
        name,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "caption"
            | "center"
            | "dd"
            | "div"
            | "dl"
            | "dt"
            | "figcaption"
            | "figure"
            | "footer"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hr"
            | "li"
            | "nav"
            | "ol"
            | "p"
            | "pre"
            | "section"
            | "table"
            | "td"
            | "th"
            | "tr"
            | "ul"
    )
}

struct Writer<'a> {
    tree: &'a Tree,
    path: &'a str,
    unit: Unit,
    /// Only the first element with an ID keeps it, as for a link in a browser.
    ids: HashSet<String>,
}

/// Cleans the chapter in the file `path`.
pub fn clean(path: &str, source: &str) -> Unit {
    let tree = parse(source);
    let mut writer = Writer {
        tree: &tree,
        path,
        unit: Unit::default(),
        ids: HashSet::new(),
    };
    writer.document();
    let mut unit = writer.unit;
    read_text(&mut unit);
    unit
}

impl Writer<'_> {
    fn document(&mut self) {
        let tree = self.tree;
        let root = tree.find(0, "html").unwrap_or(0);
        let body = tree.find(root, "body").unwrap_or(root);
        self.styles(root);

        let from_both = |name| tree.attribute(body, name).or_else(|| tree.attribute(root, name));
        self.unit.language = from_both("lang")
            .or_else(|| from_both("xml:lang"))
            .map(str::trim)
            .filter(|language| valid_language(language))
            .map(str::to_string);

        self.unit.html.push_str("<div class=\"book-body");
        for class in tree.attribute(body, "class").unwrap_or_default().split_whitespace() {
            self.unit.html.push_str(" b-");
            escape(&mut self.unit.html, class);
        }
        self.unit.html.push('"');
        if let Some(id) = tree.attribute(body, "id") {
            self.put("id", &format!("b-{}", id.trim()));
        }
        if let Some(language) = self.unit.language.clone() {
            self.put("lang", &language);
        }
        if let Some(direction) = from_both("dir").filter(|value| matches!(*value, "ltr" | "rtl")) {
            self.put("dir", direction);
        }
        if let Some(style) = tree.attribute(body, "style") {
            self.style(style);
        }
        self.unit.html.push('>');
        self.content(body);
        self.unit.html.push_str("</div>");
    }

    fn styles(&mut self, root: usize) {
        let tree = self.tree;
        for node in tree.below(root) {
            if tree.is(node, "style") {
                // In XHTML the content of a style element has entities, but the HTML parser keeps them as text.
                let text = tree.text(node).replace("&gt;", ">").replace("&lt;", "<");
                self.unit
                    .styles
                    .push(Style::Text(text.replace("&quot;", "\"").replace("&amp;", "&")));
            } else if tree.is(node, "link") {
                let relation = tree.attribute(node, "rel").unwrap_or_default().to_ascii_lowercase();
                let target = tree.attribute(node, "href").and_then(|href| resolve(self.path, href));
                if let Some((path, _)) = target
                    && relation.contains("stylesheet")
                    && !relation.contains("alternate")
                {
                    self.unit.styles.push(Style::File(path));
                }
            }
        }
    }

    /// Writes the content of `parent` without recursion, because hostile files can be very deep.
    fn content(&mut self, parent: usize) {
        enum Step {
            Open(usize, usize),
            Close(&'static str),
        }
        let tree = self.tree;
        let mut steps: Vec<Step> = Vec::new();
        let push = |steps: &mut Vec<Step>, node: usize, depth: usize| {
            steps.extend(tree.children(node).iter().rev().map(|child| Step::Open(*child, depth)));
        };
        push(&mut steps, parent, 0);
        while let Some(step) = steps.pop() {
            let (node, depth) = match step {
                Step::Open(node, depth) => (node, depth),
                Step::Close(name) => {
                    let _ = write!(self.unit.html, "</{name}>");
                    continue;
                }
            };
            let Some((name, html)) = tree.name(node) else {
                if let Data::Text(text) = &tree.0[node].data {
                    escape(&mut self.unit.html, text);
                }
                continue;
            };
            let rule = if html {
                html_rule(name)
            } else if let Some(image) = self.single_image(node) {
                self.image(node, image);
                continue;
            } else {
                match FOREIGN.iter().find(|allowed| **allowed == name) {
                    Some(name) => Rule::Keep(name),
                    None if matches!(name, "semantics" | "a" | "switch") => Rule::Unwrap,
                    None => Rule::Drop,
                }
            };
            match rule {
                Rule::Drop => self.anchor(node),
                Rule::Unwrap => {
                    self.anchor(node);
                    push(&mut steps, node, depth);
                }
                Rule::Keep(_) if depth >= MAX_DEPTH => push(&mut steps, node, depth),
                Rule::Keep("img") => self.image(node, node),
                Rule::Keep(name) => {
                    let _ = write!(self.unit.html, "<{name}");
                    if html {
                        self.attributes(node, name);
                    } else {
                        self.foreign_attributes(node, name);
                    }
                    self.unit.html.push('>');
                    if html && VOID.contains(&name) {
                        continue;
                    }
                    if name == "pre" {
                        // The parser removes the first line feed of a `pre` element.
                        self.unit.html.push('\n');
                    }
                    steps.push(Step::Close(name));
                    push(&mut steps, node, depth + 1);
                }
            }
        }
    }

    fn put(&mut self, name: &str, value: &str) {
        let _ = write!(self.unit.html, " {name}=\"");
        escape(&mut self.unit.html, value);
        self.unit.html.push('"');
    }

    fn style(&mut self, style: &str) {
        let path = self.path;
        let clean = css::declarations(style, &|address| resolve(path, address).map(|(path, _)| path));
        if !clean.is_empty() {
            self.put("style", &clean);
        }
    }

    /// Keeps the ID of an element that is not in the clean HTML, because a link can point to it.
    fn anchor(&mut self, node: usize) {
        let id = self.tree.attribute(node, "id").map(str::trim).unwrap_or_default();
        if !id.is_empty() && !self.ids.contains(id) {
            self.unit.html.push_str("<span");
            self.id(node);
            self.unit.html.push_str("></span>");
        }
    }

    fn id(&mut self, node: usize) {
        let id = self
            .tree
            .attribute(node, "id")
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let name = || self.tree.attribute(node, "name").filter(|_| self.tree.is(node, "a"));
        if let Some(id) = id.or_else(name).filter(|id| self.ids.insert(id.to_string())) {
            self.put("id", &format!("b-{id}"));
        }
    }

    fn classes(&mut self, node: usize) {
        let classes = self.tree.attribute(node, "class").unwrap_or_default();
        let classes: Vec<String> = classes.split_whitespace().map(|class| format!("b-{class}")).collect();
        if !classes.is_empty() {
            self.put("class", &classes.join(" "));
        }
    }

    fn attributes(&mut self, node: usize, name: &str) {
        let tree = self.tree;
        self.id(node);
        self.classes(node);
        if let Some(style) = tree.attribute(node, "style") {
            self.style(style);
        }
        let language = tree
            .attribute(node, "lang")
            .or_else(|| tree.attribute(node, "xml:lang"));
        if let Some(language) = language.filter(|language| valid_language(language)) {
            self.put("lang", language);
        }
        for key in ["dir", "title"] {
            if let Some(value) = tree.attribute(node, key) {
                self.put(key, value);
            }
        }
        let keys: &[&str] = match name {
            "td" | "th" => &["colspan", "rowspan", "align", "valign"],
            "col" | "colgroup" => &["span"],
            "ol" => &["start", "type"],
            "ul" => &["type"],
            "li" => &["value"],
            "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "tr" => &["align"],
            "table" => &["border"],
            _ => &[],
        };
        for key in keys {
            if let Some(value) = tree.attribute(node, key)
                && value.len() <= 20
                && value.chars().all(|next| next.is_ascii_alphanumeric() || next == '-')
            {
                self.put(key, value);
            }
        }
        let kind = format!(
            "{} {}",
            tree.attribute(node, "epub:type").unwrap_or_default(),
            tree.attribute(node, "role").unwrap_or_default()
        );
        let has = |types: &[&str]| kind.split_whitespace().any(|kind| types.contains(&kind));
        if name == "a" {
            let class = tree.attribute(node, "class").unwrap_or_default();
            if has(&["noteref", "doc-noteref"]) || class.contains("duokan-footnote") {
                self.put("data-note", "");
            }
            if let Some(href) = tree.attribute(node, "href") {
                self.link(href);
            }
        } else if has(&["footnote", "endnote", "rearnote", "doc-footnote"]) {
            self.put("data-footnote", "");
        }
    }

    fn link(&mut self, href: &str) {
        let href = href.trim();
        match scheme(href).as_deref() {
            Some("http" | "https" | "mailto") => self.put("data-href", href),
            Some(_) => {}
            None if href.starts_with("//") => self.put("data-href", &format!("https:{href}")),
            None => {
                if let Some((path, fragment)) = resolve(self.path, href) {
                    let position = self.unit.html.len();
                    self.unit.slots.push((position, Slot::Link { path, fragment }));
                }
            }
        }
    }

    /// Returns the picture of a drawing that only wraps one picture. Covers often have this form.
    fn single_image(&self, node: usize) -> Option<usize> {
        let tree = self.tree;
        if !tree.is(node, "svg") {
            return None;
        }
        let mut found = None;
        for child in tree.below(node) {
            match tree.name(child).map(|(name, _)| name) {
                None | Some("g" | "title" | "desc" | "metadata") => {}
                Some("image") if found.is_none() => found = Some(child),
                Some(_) => return None,
            }
        }
        found
    }

    /// Writes an `img` for `source`, which is the element `node` or the picture in it.
    fn image(&mut self, node: usize, source: usize) {
        let tree = self.tree;
        let address = ["src", "href", "xlink:href"]
            .iter()
            .find_map(|name| tree.attribute(source, name))
            .unwrap_or_default();
        let inline = is_inline_image(address);
        let path = resolve(self.path, address).map(|(path, _)| path);
        let path = path.filter(|_| !address.trim().is_empty() && !inline);
        if path.is_none() && !inline {
            return self.anchor(node);
        }
        self.unit.html.push_str("<img");
        self.id(node);
        self.classes(node);
        let mut style = tree.attribute(node, "style").unwrap_or_default().to_string();
        if tree.is(node, "img") {
            for key in ["width", "height"] {
                // `width` and `height` tell the browser the real size of the picture, so the wish of the book moves here.
                if let Some(value) = tree.attribute(node, key).and_then(css::length) {
                    let _ = write!(style, ";{key}:{value}");
                }
            }
            if let Some(alt) = tree.attribute(node, "alt") {
                self.put("alt", alt);
            }
            let class = tree.attribute(node, "class").unwrap_or_default();
            if class.contains("qqreader-footnote") {
                self.put("data-note", "");
            } else if let Some(note) = tree.attribute(node, "zy-footnote") {
                self.put("data-note", note);
            }
        }
        self.style(&style);
        if inline {
            self.put("src", address.trim());
        } else if let Some(path) = path {
            let position = self.unit.html.len();
            self.unit.slots.push((position, Slot::Image { path }));
        }
        self.unit.html.push('>');
    }

    fn foreign_attributes(&mut self, node: usize, name: &str) {
        let Data::Element(_, attributes) = &self.tree.0[node].data else {
            return;
        };
        for attribute in attributes {
            let value = attribute.value.trim();
            match &*attribute.name.local {
                "id" if self.ids.insert(value.to_string()) => self.put("id", &format!("b-{value}")),
                "href" if name == "use" => {
                    if let Some(id) = value.strip_prefix('#') {
                        self.put("href", &format!("#b-{id}"));
                    }
                }
                "href" if name == "image" => {
                    if is_inline_image(value) {
                        self.put("href", value);
                    } else if let Some((path, _)) = resolve(self.path, value) {
                        let position = self.unit.html.len();
                        self.unit.slots.push((position, Slot::Image { path }));
                    }
                }
                "style" => self.style(&attribute.value),
                key if FOREIGN_ATTRIBUTES.contains(&key) => {
                    if let Some(value) = drawing_value(key, value) {
                        self.put(key, &value);
                    }
                }
                _ => {}
            }
        }
    }
}

/// Returns the value of an attribute of a drawing or a formula if it has a safe form for this attribute.
///
/// Browsers read many of these values as CSS, so a value can ask for a file outside the book.
/// Therefore only known forms stay. No form has a backslash, because it can hide the name of a function.
fn drawing_value<'a>(key: &str, value: &'a str) -> Option<Cow<'a, str>> {
    if value.contains('\\') || value.contains("/*") {
        return None;
    }
    let safe = match key {
        "fill" | "stroke" => {
            let Some((id, rest)) = reference(value) else {
                return is_color(value).then_some(value.into());
            };
            // The colour after the reference is for a missing part.
            return match rest {
                "" => Some(format!("url(#b-{id})").into()),
                color => is_color(color).then(|| format!("url(#b-{id}) {color}").into()),
            };
        }
        "clip-path" | "mask" | "marker-start" | "marker-mid" | "marker-end" => {
            return match reference(value) {
                Some((id, "")) => Some(format!("url(#b-{id})").into()),
                _ => is_plain(value).then_some(value.into()),
            };
        }
        "stop-color" => is_color(value),
        "transform" | "gradientTransform" => is_transform(value),
        "font-family" if !value.contains(['/', '(']) => return css::font_family(value).map(Cow::Owned),
        // The signs around a formula, for example `(` or `|`. They are not CSS.
        "open" | "close" | "separators" => value.chars().count() <= 8,
        _ => is_plain(value),
    };
    safe.then_some(value.into())
}

/// Numbers, lengths, names and path data. These signs cannot make a function, a text or an address.
fn is_plain(value: &str) -> bool {
    value
        .bytes()
        .all(|next| next.is_ascii_alphanumeric() || next.is_ascii_whitespace() || b"+-.,%".contains(&next))
}

fn is_color(value: &str) -> bool {
    if let Some(digits) = value.strip_prefix('#') {
        return digits.bytes().all(|next| next.is_ascii_hexdigit());
    }
    match value.split_once('(') {
        Some((name, rest)) => {
            ["rgb", "rgba", "hsl", "hsla"]
                .iter()
                .any(|known| name.eq_ignore_ascii_case(known))
                && rest
                    .strip_suffix(')')
                    .is_some_and(|values| is_plain(&values.replace('/', " ")))
        }
        None => is_plain(value),
    }
}

fn is_transform(value: &str) -> bool {
    let mut rest = value.trim_start();
    while let Some((name, after)) = rest.split_once('(') {
        let known = ["translate", "scale", "rotate", "skewX", "skewY", "matrix"].contains(&name.trim_end());
        let Some((values, after)) = after.split_once(')').filter(|(values, _)| known && is_plain(values)) else {
            return false;
        };
        rest = after.trim_start_matches(|next: char| next == ',' || next.is_ascii_whitespace());
        if rest.is_empty() {
            return values.bytes().any(|next| next.is_ascii_digit());
        }
    }
    rest == "none"
}

/// Splits `url(#id) rest`. The reference points to another part of the same drawing.
fn reference(value: &str) -> Option<(&str, &str)> {
    let start = value.get(..4).filter(|start| start.eq_ignore_ascii_case("url("))?;
    let (address, rest) = value[start.len()..].split_once(')')?;
    let address = address.trim();
    let address = ['"', '\'']
        .iter()
        .find_map(|quote| address.strip_prefix(*quote)?.strip_suffix(*quote))
        .unwrap_or(address);
    let id = address.strip_prefix('#')?;
    let safe = !id.is_empty() && !id.contains(|next: char| next.is_whitespace() || "()'\"<>".contains(next));
    safe.then_some((id, rest.trim()))
}

fn valid_language(language: &str) -> bool {
    (2..=35).contains(&language.len()) && language.chars().all(|next| next.is_ascii_alphanumeric() || next == '-')
}

fn is_inline_image(address: &str) -> bool {
    let Some((kind, data)) = address.trim().split_once(";base64,") else {
        return false;
    };
    matches!(
        kind.to_ascii_lowercase().as_str(),
        "data:image/png" | "data:image/jpeg" | "data:image/jpg" | "data:image/gif" | "data:image/webp"
    ) && data
        .chars()
        .all(|next| next.is_ascii_alphanumeric() || "+/= \n\r\t".contains(next))
}

/// Reads the text and the positions from the clean HTML.
fn read_text(unit: &mut Unit) {
    enum Step {
        Open(usize),
        Break,
    }
    let tree = parse_fragment(&unit.html);
    let mut steps = vec![Step::Open(0)];
    while let Some(step) = steps.pop() {
        let node = match step {
            Step::Open(node) => node,
            Step::Break => {
                unit.mark_break();
                continue;
            }
        };
        if let Data::Text(text) = &tree.0[node].data {
            unit.length += text.encode_utf16().count() as u32;
            unit.text.push_str(text);
            if !text.trim().is_empty() {
                unit.end = unit.length;
            }
            continue;
        }
        if let Some((name, _)) = tree.name(node) {
            if is_block(name) || name == "br" {
                unit.mark_break();
                steps.push(Step::Break);
            }
            if matches!(name, "img" | "svg" | "math") {
                unit.end = unit.length + 1;
            }
            if let Some(id) = tree.attribute(node, "id").and_then(|id| id.strip_prefix("b-")) {
                unit.anchors.entry(id.to_string()).or_insert(unit.length);
            }
            if unit.heading.is_none() && matches!(name, "h1" | "h2" | "h3") {
                let heading = tree.text(node).split_whitespace().collect::<Vec<_>>().join(" ");
                unit.heading = Some(heading).filter(|heading| !heading.is_empty());
            }
        }
        steps.extend(tree.children(node).iter().rev().map(|child| Step::Open(*child)));
    }
}

impl Unit {
    fn mark_break(&mut self) {
        if self.breaks.last() != Some(&self.length) {
            self.breaks.push(self.length);
        }
    }
}

/// The elements that can hold one paragraph. The same list as `PARAGRAPHS` in src/reader/translation.ts.
const PARAGRAPHS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "center",
    "dd",
    "div",
    "dt",
    "figcaption",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "li",
    "nav",
    "p",
    "section",
];

/// The text of one element without another paragraph in it.
#[derive(Clone, Debug, PartialEq)]
pub struct Paragraph {
    /// UTF-16 offsets in the text of the unit, without the space at both ends.
    pub start: u32,
    pub end: u32,
    /// Without footnote numbers. Only a line break of the book is a line feed.
    pub text: String,
}

impl Unit {
    /// Finds the paragraphs. Text next to another paragraph in the same element, tables and code are not included.
    pub fn paragraphs(&self) -> Vec<Paragraph> {
        enum Step {
            Open(usize),
            Close(bool, bool),
        }
        #[derive(Default)]
        struct Open {
            text: String,
            range: Option<(u32, u32)>,
            outer: bool,
        }
        let tree = parse_fragment(&self.html);
        let mut found = Vec::new();
        let mut open: Vec<Open> = Vec::new();
        let (mut offset, mut hidden) = (0, 0);
        let mut steps = vec![Step::Open(0)];
        while let Some(step) = steps.pop() {
            let node = match step {
                Step::Open(node) => node,
                Step::Close(paragraph, hides) => {
                    hidden -= u32::from(hides);
                    if paragraph
                        && let Some(Open {
                            text,
                            range: Some((start, end)),
                            outer: false,
                        }) = open.pop()
                    {
                        let lines = text
                            .split('\n')
                            .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "));
                        let lines: Vec<String> = lines.filter(|line| !line.is_empty()).collect();
                        let text = lines.join("\n");
                        found.push(Paragraph { start, end, text });
                    }
                    continue;
                }
            };
            if let Data::Text(text) = &tree.0[node].data {
                let length = text.encode_utf16().count() as u32;
                if let Some(open) = open.last_mut().filter(|_| hidden == 0 && !text.trim().is_empty()) {
                    let units = |text: &str| text.encode_utf16().count() as u32;
                    let start = offset + length - units(text.trim_start());
                    let end = offset + units(text.trim_end());
                    open.range = Some((open.range.map_or(start, |range| range.0), end));
                }
                if let Some(open) = open.last_mut().filter(|_| hidden == 0) {
                    // A line feed in the file is only a space.
                    open.text.push_str(&text.replace('\n', " "));
                }
                offset += length;
                continue;
            }
            let name = tree.name(node).map_or("", |(name, _)| name);
            let paragraph = PARAGRAPHS.contains(&name);
            let hides = matches!(name, "sup" | "rt" | "rp" | "pre" | "svg" | "math");
            if name == "br"
                && let Some(open) = open.last_mut()
            {
                open.text.push('\n');
            }
            if (paragraph || name == "table")
                && let Some(outer) = open.last_mut()
            {
                outer.outer = true;
            }
            if paragraph {
                open.push(Open::default());
            }
            hidden += u32::from(hides);
            steps.push(Step::Close(paragraph, hides));
            steps.extend(tree.children(node).iter().rev().map(|child| Step::Open(*child)));
        }
        found
    }
}

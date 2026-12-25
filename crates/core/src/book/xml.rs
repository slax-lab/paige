//! A small tolerant reader for the XML files of an EPUB. It keeps what it can read of a damaged file.

use quick_xml::escape::resolve_html5_entity;
use quick_xml::events::{BytesStart, Event};
use quick_xml::reader::Reader;

/// Deeper elements become children of the last allowed level, so recursion over the tree is safe.
const MAX_DEPTH: usize = 100;

#[derive(Debug, Default)]
pub struct Node {
    /// The name without the prefix, for example `title` for `dc:title`.
    pub name: String,
    attributes: Vec<(String, String)>,
    pub children: Vec<Node>,
    text: String,
}

impl Node {
    pub fn attribute(&self, name: &str) -> Option<&str> {
        let found = self.attributes.iter().find(|(key, _)| key == name)?;
        Some(found.1.trim())
    }

    pub fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|node| node.name == name)
    }

    pub fn children_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Node> {
        self.children.iter().filter(move |node| node.name == name)
    }

    /// Returns all elements below this one with the name.
    pub fn all<'a>(&'a self, name: &str) -> Vec<&'a Node> {
        let mut found = Vec::new();
        let mut stack: Vec<&Node> = self.children.iter().rev().collect();
        while let Some(node) = stack.pop() {
            if node.name == name {
                found.push(node);
            }
            stack.extend(node.children.iter().rev());
        }
        found
    }

    /// The text of this element and its children, with single spaces.
    pub fn text(&self) -> String {
        let mut text = self.text.clone();
        for child in &self.children {
            text.push(' ');
            text.push_str(&child.text());
        }
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }
}

fn local(name: &str) -> String {
    name.rsplit(':').next().unwrap_or(name).to_lowercase()
}

fn element(tag: &BytesStart) -> Node {
    let mut node = Node {
        name: local(tag.name().as_ref()),
        ..Node::default()
    };
    for attribute in tag.html_attributes().with_checks(false).flatten() {
        let raw: &str = &attribute.value;
        let value = quick_xml::escape::unescape_with(raw, resolve_html5_entity)
            .map_or_else(|_| raw.to_string(), |value| value.into_owned());
        node.attributes.push((local(attribute.key.as_ref()), value));
    }
    node
}

pub fn parse(text: &str) -> Node {
    let mut reader = Reader::from_str(text);
    let config = reader.config_mut();
    config.allow_dangling_amp = true;
    config.allow_unmatched_ends = true;
    config.check_end_names = false;

    let mut open = vec![Node::default()];
    // An error ends the loop, because the reader cannot always continue after it.
    while let Ok(event) = reader.read_event() {
        let deep = open.len() >= MAX_DEPTH;
        let Some(top) = open.last_mut() else { break };
        match event {
            Event::Start(tag) if !deep => open.push(element(&tag)),
            Event::Start(tag) | Event::Empty(tag) => top.children.push(element(&tag)),
            Event::End(tag) => {
                let name = local(tag.name().as_ref());
                if let Some(index) = open.iter().rposition(|node| node.name == name && !name.is_empty()) {
                    close(&mut open, index);
                }
            }
            Event::Text(text) => top.text.push_str(&text),
            Event::CData(text) => top.text.push_str(&text),
            Event::GeneralRef(reference) => match reference.resolve_char_ref() {
                Ok(Some(character)) => top.text.push(character),
                _ => top.text.push_str(resolve_html5_entity(&reference).unwrap_or_default()),
            },
            Event::Eof => break,
            _ => {}
        }
    }
    close(&mut open, 1);
    open.pop().unwrap_or_default()
}

/// Closes all elements from `index` to the top.
fn close(open: &mut Vec<Node>, index: usize) {
    while open.len() > index.max(1) {
        if let (Some(node), Some(parent)) = (open.pop(), open.last_mut()) {
            parent.children.push(node);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_names_attributes_and_entities() {
        let root = parse("<a><dc:title x:id='1'>A &amp; B&nbsp;C &#x4e2d;</dc:title><b/></a>");
        let title = root.all("title")[0];
        assert_eq!(
            (title.text().as_str(), title.attribute("id")),
            ("A & B C 中", Some("1"))
        );
        assert_eq!(root.children[0].children.len(), 2);
    }

    #[test]
    fn keeps_the_readable_part_of_a_damaged_file() {
        let root = parse("<a><b>one</b><c x=1>R & D<b>two</b></a><b>three");
        let texts: Vec<_> = root.all("b").iter().map(|node| node.text()).collect();
        assert_eq!(texts, ["one", "two", "three"]);
        assert_eq!(root.all("c")[0].attribute("x"), Some("1"));
    }

    #[test]
    fn survives_very_deep_files() {
        let root = parse(&"<a>".repeat(200_000));
        assert_eq!(root.children.len(), 1);
    }
}

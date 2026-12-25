//! Reads the structure of an EPUB: the metadata, the reading order and the contents.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek};

use super::Metadata;
use super::archive::{self, Archive, drm, resolve};
use super::html;
use super::xml::{self, Node};
use crate::{Error, Result};

const MAX_TOC_DEPTH: usize = 12;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FontCipher {
    Idpf,
    Adobe,
}

#[derive(Debug, Default)]
pub struct TocEntry {
    pub title: String,
    /// The full path of the target and the ID of the element.
    pub target: Option<(String, Option<String>)>,
    pub children: Vec<TocEntry>,
}

#[derive(Debug, Default)]
pub struct Package {
    pub metadata: Metadata,
    /// The full path of the package file. Units and resources are relative to its directory.
    pub path: String,
    /// The full paths of the chapters in reading order.
    pub spine: Vec<String>,
    pub toc: Vec<TocEntry>,
    pub rtl: bool,
    pub fonts: HashMap<String, FontCipher>,
    /// The identifier of the book. It is the key of the font cipher.
    pub identifier: String,
}

struct Item {
    path: String,
    kind: String,
    properties: String,
}

impl Item {
    fn is_chapter(&self) -> bool {
        let extension = self.path.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
        self.kind.contains("html")
            || matches!(self.kind.as_str(), "text/x-oeb1-document" | "image/svg+xml")
            || matches!(extension.as_str(), "xhtml" | "html" | "htm" | "xht")
            || self.is_picture()
    }

    fn is_picture(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/jpg"
        )
    }
}

impl Package {
    pub fn read<R: Read + Seek>(archive: &mut Archive<R>) -> Result<Self> {
        let fonts = encryption(archive)?;
        let path = find_package(archive)?;
        let root = xml::parse(&archive.text(&path)?);

        let mut items: HashMap<String, Item> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for node in root.all("item") {
            let (Some(id), Some(href)) = (node.attribute("id"), node.attribute("href")) else {
                continue;
            };
            let Some((target, _)) = resolve(&path, href) else {
                continue;
            };
            let Some(target) = existing(archive, &target) else {
                continue;
            };
            order.push(id.into());
            items.insert(
                id.into(),
                Item {
                    path: target,
                    kind: node.attribute("media-type").unwrap_or_default().to_ascii_lowercase(),
                    properties: node.attribute("properties").unwrap_or_default().into(),
                },
            );
        }

        let mut spine: Vec<String> = root
            .all("itemref")
            .iter()
            .filter_map(|node| items.get(node.attribute("idref")?))
            .filter(|item| item.is_chapter())
            .map(|item| item.path.clone())
            .collect();
        if spine.is_empty() {
            let chapters = order.iter().filter_map(|id| items.get(id));
            spine = chapters
                .filter(|item| item.is_chapter() && !item.is_picture())
                .map(|item| item.path.clone())
                .collect();
        }
        let mut seen = HashSet::new();
        spine.retain(|path| seen.insert(path.clone()));
        if spine.is_empty() {
            return Err(Error::new("badBook", "the book has no chapters"));
        }

        let spine_node = root.all("spine").first().copied();
        let rtl = spine_node.and_then(|node| node.attribute("page-progression-direction")) == Some("rtl");
        let mut package = Self {
            metadata: metadata(&root),
            identifier: identifier(&root),
            path,
            spine,
            toc: Vec::new(),
            rtl,
            fonts,
        };
        package.toc = package.read_toc(archive, &items, spine_node);
        package.metadata.cover = package
            .find_cover(archive, &items, &root)
            .map(|path| package.relative(&path));
        Ok(package)
    }

    /// Returns the path that the interface uses. A path outside the directory of the package starts with `/`.
    pub fn relative(&self, full: &str) -> String {
        let directory = self.path.rfind('/').map_or("", |end| &self.path[..=end]);
        match full.strip_prefix(directory) {
            Some(path) => path.into(),
            None => format!("/{full}"),
        }
    }

    /// The opposite of `relative`.
    pub fn full(&self, path: &str) -> String {
        match path.strip_prefix('/') {
            Some(path) => archive::normalize(path),
            None => {
                let directory = self.path.rfind('/').map_or("", |end| &self.path[..=end]);
                archive::normalize(&format!("{directory}{path}"))
            }
        }
    }

    fn read_toc<R: Read + Seek>(
        &self,
        archive: &mut Archive<R>,
        items: &HashMap<String, Item>,
        spine: Option<&Node>,
    ) -> Vec<TocEntry> {
        let nav = items
            .values()
            .find(|item| item.properties.split_whitespace().any(|property| property == "nav"));
        if let Some(nav) = nav
            && let Ok(text) = archive.text(&nav.path)
        {
            let toc = nav_toc(&text, &nav.path);
            if !toc.is_empty() {
                return toc;
            }
        }
        let ncx = spine
            .and_then(|node| items.get(node.attribute("toc")?))
            .or_else(|| items.values().find(|item| item.kind == "application/x-dtbncx+xml"))
            .or_else(|| {
                items
                    .values()
                    .find(|item| item.path.to_ascii_lowercase().ends_with(".ncx"))
            });
        let Some(ncx) = ncx else { return Vec::new() };
        let Ok(text) = archive.text(&ncx.path) else {
            return Vec::new();
        };
        let root = xml::parse(&text);
        let map = root
            .all("navmap")
            .first()
            .copied()
            .map(|map| ncx_entries(map, &ncx.path, 0));
        map.unwrap_or_default()
    }

    fn find_cover<R: Read + Seek>(
        &self,
        archive: &mut Archive<R>,
        items: &HashMap<String, Item>,
        root: &Node,
    ) -> Option<String> {
        let picture = |item: &&Item| item.kind.starts_with("image/");
        let by_property = items.values().find(|item| {
            item.properties
                .split_whitespace()
                .any(|property| property == "cover-image")
        });
        if let Some(item) = by_property {
            return Some(item.path.clone());
        }
        // EPUB 2: `<meta name="cover" content="ID"/>`. Some books have a path there.
        let meta = root
            .all("meta")
            .into_iter()
            .find(|node| node.attribute("name") == Some("cover"));
        if let Some(content) = meta.and_then(|node| node.attribute("content")) {
            if let Some(item) = items.get(content).filter(picture) {
                return Some(item.path.clone());
            }
            let path = resolve(&self.path, content).and_then(|(path, _)| existing(archive, &path));
            if let Some(path) = path.filter(|path| items.values().any(|item| item.path == *path && picture(&item))) {
                return Some(path);
            }
        }
        let mut named: Vec<&String> = items
            .iter()
            .filter(|(id, item)| {
                let file = item.path.rsplit('/').next().unwrap_or_default();
                picture(item) && (id.to_lowercase().contains("cover") || file.to_lowercase().contains("cover"))
            })
            .map(|(_, item)| &item.path)
            .collect();
        named.sort();
        if let Some(path) = named.first() {
            return Some((*path).clone());
        }
        // The first page of many books is only a picture.
        let first = self.spine.first()?;
        let tree = html::parse(&archive.text(first).ok()?);
        let image = tree
            .below(0)
            .find(|node| tree.is(*node, "img") || tree.is(*node, "image"))?;
        let address = ["src", "href", "xlink:href"]
            .iter()
            .find_map(|name| tree.attribute(image, name))?;
        existing(archive, &resolve(first, address)?.0)
    }
}

/// Returns the real name of a file, because the case in the book can be wrong.
fn existing<R: Read + Seek>(archive: &Archive<R>, path: &str) -> Option<String> {
    archive.name(path).map(str::to_string)
}

fn find_package<R: Read + Seek>(archive: &mut Archive<R>) -> Result<String> {
    if let Ok(text) = archive.text("META-INF/container.xml") {
        for node in xml::parse(&text).all("rootfile") {
            let path = node.attribute("full-path").and_then(|path| resolve("", path));
            if let Some(path) = path.and_then(|(path, _)| existing(archive, &path)) {
                return Ok(path);
            }
        }
    }
    let found = archive
        .names()
        .iter()
        .find(|name| name.to_ascii_lowercase().ends_with(".opf"));
    found
        .cloned()
        .ok_or_else(|| Error::new("badBook", "the book has no package file"))
}

/// Returns the encrypted fonts. Any other encrypted file means that the book has copy protection.
fn encryption<R: Read + Seek>(archive: &mut Archive<R>) -> Result<HashMap<String, FontCipher>> {
    if archive.contains("META-INF/license.lcpl") || archive.contains("META-INF/sinf.xml") {
        return Err(drm());
    }
    let mut fonts = HashMap::new();
    if !archive.contains("META-INF/encryption.xml") {
        return Ok(fonts);
    }
    for data in xml::parse(&archive.text("META-INF/encryption.xml")?).all("encrypteddata") {
        let method = data
            .child("encryptionmethod")
            .and_then(|node| node.attribute("algorithm"));
        let cipher = match method {
            Some("http://www.idpf.org/2008/embedding") => FontCipher::Idpf,
            Some("http://ns.adobe.com/pdf/enc#RC") => FontCipher::Adobe,
            _ => return Err(drm()),
        };
        let path = data
            .all("cipherreference")
            .first()
            .and_then(|node| node.attribute("uri").map(str::to_string));
        if let Some((path, _)) = path.and_then(|path| resolve("", &path)) {
            fonts.insert(existing(archive, &path).unwrap_or(path), cipher);
        }
    }
    Ok(fonts)
}

fn identifier(root: &Node) -> String {
    let wanted = root
        .all("package")
        .first()
        .and_then(|node| node.attribute("unique-identifier").map(str::to_string));
    let all = root.all("identifier");
    let found = all
        .iter()
        .find(|node| wanted.is_some() && node.attribute("id") == wanted.as_deref());
    found.or(all.first()).map(|node| node.text()).unwrap_or_default()
}

/// The shelf shows one line. A damaged file can have thousands.
const MAX_AUTHORS: usize = 50;

fn metadata(root: &Node) -> Metadata {
    let first = |name: &str| {
        root.all(name)
            .iter()
            .map(|node| node.text())
            .find(|text| !text.is_empty())
    };
    let language = first("language").unwrap_or_default();
    // EPUB 3 has the role in `<meta refines="#creator" property="role">aut</meta>`.
    let mut roles: HashMap<&str, String> = HashMap::new();
    for meta in root.all("meta") {
        if let Some(id) = meta.attribute("refines").and_then(|target| target.strip_prefix('#'))
            && meta.attribute("property") == Some("role")
        {
            roles.entry(id).or_insert_with(|| meta.text());
        }
    }
    let role = |node: &Node| {
        node.attribute("role")
            .map(str::to_string)
            .or_else(|| roles.get(node.attribute("id")?).cloned())
    };
    let creators = root.all("creator");
    let authors: Vec<String> = creators
        .iter()
        .filter(|node| role(node).is_none_or(|role| role.is_empty() || role == "aut"))
        .map(|node| node.text())
        .filter(|name| !name.is_empty())
        .take(MAX_AUTHORS)
        .collect();
    let separator = if language.to_ascii_lowercase().starts_with("zh") {
        "、"
    } else {
        ", "
    };
    Metadata {
        title: first("title").unwrap_or_default(),
        author: match authors.is_empty() {
            true => creators.first().map(|node| node.text()).unwrap_or_default(),
            false => authors.join(separator),
        },
        language,
        description: first("description")
            .map(|text| html::plain(&text))
            .filter(|text| !text.is_empty()),
        cover: None,
    }
}

fn ncx_entries(parent: &Node, path: &str, depth: usize) -> Vec<TocEntry> {
    if depth >= MAX_TOC_DEPTH {
        return Vec::new();
    }
    parent
        .children_named("navpoint")
        .map(|point| TocEntry {
            title: point.child("navlabel").map(Node::text).unwrap_or_default(),
            target: point
                .child("content")
                .and_then(|node| resolve(path, node.attribute("src")?)),
            children: ncx_entries(point, path, depth + 1),
        })
        .collect()
}

pub(super) fn nav_toc(text: &str, path: &str) -> Vec<TocEntry> {
    let tree = html::parse(text);
    let navs: Vec<usize> = tree.below(0).filter(|node| tree.is(*node, "nav")).collect();
    let toc = navs.iter().find(|node| {
        let kind = tree
            .attribute(**node, "epub:type")
            .or_else(|| tree.attribute(**node, "role"));
        kind.is_some_and(|kind| kind.split_whitespace().any(|kind| kind == "toc" || kind == "doc-toc"))
    });
    let Some(list) = toc
        .or(navs.first())
        .and_then(|nav| tree.find(*nav, "ol").or_else(|| tree.find(*nav, "ul")))
    else {
        return Vec::new();
    };
    nav_entries(&tree, list, path, 0)
}

fn nav_entries(tree: &html::Tree, list: usize, path: &str, depth: usize) -> Vec<TocEntry> {
    if depth >= MAX_TOC_DEPTH {
        return Vec::new();
    }
    let items = tree.children(list).iter().filter(|node| tree.is(**node, "li"));
    items
        .map(|item| {
            let mut entry = TocEntry::default();
            for child in tree.children(*item) {
                if tree.is(*child, "ol") || tree.is(*child, "ul") {
                    entry.children.extend(nav_entries(tree, *child, path, depth + 1));
                    continue;
                }
                let link = if tree.is(*child, "a") {
                    Some(*child)
                } else {
                    tree.find(*child, "a")
                };
                if let Some(link) = link.filter(|_| entry.target.is_none()) {
                    entry.target = tree.attribute(link, "href").and_then(|href| resolve(path, href));
                }
                if entry.title.is_empty() {
                    let text = tree.text(link.unwrap_or(*child));
                    entry.title = text.split_whitespace().collect::<Vec<_>>().join(" ");
                }
            }
            entry
        })
        .collect()
}

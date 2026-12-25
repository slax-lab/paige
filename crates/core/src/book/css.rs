//! Cleans the style sheets of a book. Only known properties and values stay.
//!
//! The interface puts the text of a book directly in its page. Therefore each selector starts with `.book-text`,
//! `body` becomes `.book-body`, and classes and IDs get the prefix `b-`, as in the clean HTML.

use cssparser::{
    AtRuleParser, BasicParseErrorKind, CowRcStr, Delimiter, ParseError, Parser, ParserState, QualifiedRuleParser,
    StyleSheetParser, ToCss, Token,
};
use std::fmt::Write;

type Failure = ParseError<()>;
/// Turns an address in the style sheet into the path of a file in the book.
pub type Resolve<'a> = &'a dyn Fn(&str) -> Option<String>;

const PROPERTIES: &[&str] = &[
    "background",
    "background-color",
    "background-image",
    "background-position",
    "background-repeat",
    "background-size",
    "border",
    "border-bottom",
    "border-bottom-color",
    "border-bottom-left-radius",
    "border-bottom-right-radius",
    "border-bottom-style",
    "border-bottom-width",
    "border-collapse",
    "border-color",
    "border-left",
    "border-left-color",
    "border-left-style",
    "border-left-width",
    "border-radius",
    "border-right",
    "border-right-color",
    "border-right-style",
    "border-right-width",
    "border-spacing",
    "border-style",
    "border-top",
    "border-top-color",
    "border-top-left-radius",
    "border-top-right-radius",
    "border-top-style",
    "border-top-width",
    "border-width",
    "box-shadow",
    "box-sizing",
    "break-after",
    "break-before",
    "break-inside",
    "caption-side",
    "clear",
    "color",
    "content",
    "counter-increment",
    "counter-reset",
    "direction",
    "display",
    "empty-cells",
    "fill",
    "float",
    "font",
    "font-family",
    "font-feature-settings",
    "font-size",
    "font-style",
    "font-variant",
    "font-variant-caps",
    "font-variant-numeric",
    "font-weight",
    "height",
    "hyphens",
    "letter-spacing",
    "line-height",
    "list-style",
    "list-style-image",
    "list-style-position",
    "list-style-type",
    "margin",
    "margin-block-end",
    "margin-block-start",
    "margin-bottom",
    "margin-inline-end",
    "margin-inline-start",
    "margin-left",
    "margin-right",
    "margin-top",
    "max-height",
    "max-width",
    "min-width",
    "object-fit",
    "opacity",
    "orphans",
    "padding",
    "padding-bottom",
    "padding-inline-end",
    "padding-inline-start",
    "padding-left",
    "padding-right",
    "padding-top",
    "quotes",
    "ruby-align",
    "ruby-position",
    "stroke",
    "table-layout",
    "text-align",
    "text-align-last",
    "text-decoration",
    "text-decoration-color",
    "text-decoration-line",
    "text-decoration-style",
    "text-emphasis",
    "text-emphasis-color",
    "text-emphasis-position",
    "text-emphasis-style",
    "text-indent",
    "text-shadow",
    "text-transform",
    "text-underline-offset",
    "unicode-bidi",
    "vertical-align",
    "visibility",
    "white-space",
    "widows",
    "width",
    "word-spacing",
];

const FUNCTIONS: &[&str] = &[
    "rgb", "rgba", "hsl", "hsla", "calc", "min", "max", "clamp", "counter", "counters",
];

/// The properties with a value that can be a text.
const TEXTS: &[&str] = &[
    "content",
    "font",
    "font-family",
    "font-feature-settings",
    "list-style",
    "list-style-type",
    "quotes",
    "text-emphasis",
    "text-emphasis-style",
];

const PSEUDOS: &[&str] = &[
    "after",
    "before",
    "empty",
    "first-child",
    "first-letter",
    "first-line",
    "first-of-type",
    "lang",
    "last-child",
    "last-of-type",
    "link",
    "not",
    "nth-child",
    "nth-last-child",
    "nth-last-of-type",
    "nth-of-type",
    "only-child",
    "only-of-type",
    "marker",
];

fn invalid() -> Failure {
    ParseError::from_basic_kind(BasicParseErrorKind::QualifiedRuleInvalid)
}

#[derive(Debug, Default, PartialEq)]
pub struct Sheet {
    pub css: String,
    /// The style sheets that must come before this one.
    pub imports: Vec<String>,
}

pub fn sheet(source: &str, resolve: Resolve) -> Sheet {
    let mut cleaner = Cleaner {
        resolve,
        imports: Vec::new(),
    };
    let css = cleaner.rules(&mut Parser::new(source));
    Sheet {
        css,
        imports: cleaner.imports,
    }
}

/// Cleans the value of a `style` attribute.
pub fn declarations(source: &str, resolve: Resolve) -> String {
    read_declarations(&mut Parser::new(source), resolve, PROPERTIES)
}

/// Reads the value of a `width` or `height` attribute.
pub fn length(value: &str) -> Option<String> {
    let value = value.trim();
    let digits = value.trim_end_matches("px").trim_end_matches('%');
    let number: f32 = digits
        .parse()
        .ok()
        .filter(|number| *number > 0.0 && *number < 100_000.0)?;
    Some(format!("{number}{}", if value.ends_with('%') { "%" } else { "px" }))
}

struct Cleaner<'a> {
    resolve: Resolve<'a>,
    imports: Vec<String>,
}

enum AtRule {
    Import(String),
    FontFace,
    Media(String),
}

impl Cleaner<'_> {
    fn rules(&mut self, input: &mut Parser) -> String {
        let mut css = String::new();
        // A wrong rule is an error. The parser continues after it.
        for rule in StyleSheetParser::new(input, self) {
            css.push_str(&rule.unwrap_or_default());
        }
        css
    }
}

impl<'i> AtRuleParser<'i> for Cleaner<'_> {
    type Prelude = AtRule;
    type AtRule = String;
    type Error = ();

    fn parse_prelude(&mut self, name: CowRcStr<'i>, input: &mut Parser<'i>) -> Result<AtRule, Failure> {
        match name.to_ascii_lowercase().as_str() {
            "import" => {
                let address = input.expect_url_or_string()?.to_string();
                let start = input.position();
                while input.next().is_ok() {}
                if input.slice_from(start).contains("print") {
                    return Err(invalid());
                }
                (self.resolve)(&address).map(AtRule::Import).ok_or_else(invalid)
            }
            "font-face" => Ok(AtRule::FontFace),
            "media" => {
                let mut query = String::new();
                media(input, &mut query)?;
                Ok(AtRule::Media(query.trim().into()))
            }
            _ => Err(invalid()),
        }
    }

    fn rule_without_block(&mut self, prelude: AtRule, _: &ParserState) -> Result<String, ()> {
        if let AtRule::Import(path) = prelude {
            self.imports.push(path);
        }
        Ok(String::new())
    }

    fn parse_block(&mut self, prelude: AtRule, _: &ParserState, input: &mut Parser<'i>) -> Result<String, Failure> {
        match prelude {
            AtRule::Import(_) => Err(invalid()),
            AtRule::FontFace => {
                let properties = &[
                    "font-family",
                    "src",
                    "font-weight",
                    "font-style",
                    "font-stretch",
                    "unicode-range",
                ];
                let content = read_declarations(input, self.resolve, properties);
                if !content.contains("src:") {
                    return Err(invalid());
                }
                Ok(format!("@font-face{{{content}}}\n"))
            }
            AtRule::Media(query) => Ok(format!("@media {query}{{{}}}\n", self.rules(input))),
        }
    }
}

impl<'i> QualifiedRuleParser<'i> for Cleaner<'_> {
    type Prelude = String;
    type QualifiedRule = String;
    type Error = ();

    fn parse_prelude(&mut self, input: &mut Parser<'i>) -> Result<String, Failure> {
        // One wrong selector does not remove the others.
        let selectors = input.parse_comma_separated_ignoring_errors(|input| selector(input));
        if selectors.is_empty() {
            return Err(invalid());
        }
        Ok(selectors.join(","))
    }

    fn parse_block(&mut self, prelude: String, _: &ParserState, input: &mut Parser<'i>) -> Result<String, Failure> {
        let content = read_declarations(input, self.resolve, PROPERTIES);
        Ok(if content.is_empty() {
            String::new()
        } else {
            format!("{prelude}{{{content}}}\n")
        })
    }
}

fn media(input: &mut Parser, out: &mut String) -> Result<(), Failure> {
    while let Ok(token) = input.next_including_whitespace().cloned() {
        match &token {
            Token::ParenthesisBlock => {
                out.push('(');
                input.parse_nested_block(|input| media(input, out))?;
                out.push(')');
            }
            Token::WhiteSpace(_) => out.push(' '),
            Token::Ident(_) | Token::Number { .. } | Token::Dimension { .. } | Token::Colon | Token::Comma => {
                write(out, &token);
            }
            Token::Delim('<' | '>' | '=' | '/') => write(out, &token),
            _ => return Err(invalid()),
        }
    }
    Ok(())
}

fn write(out: &mut String, token: &Token) {
    // Writing to a string does not fail.
    let _ = token.to_css(out);
}

fn identifier(out: &mut String, start: &str, name: &str) {
    out.push_str(start);
    let _ = cssparser::serialize_identifier(&format!("b-{name}"), out);
}

fn selector(input: &mut Parser) -> Result<String, Failure> {
    let mut out = String::new();
    compounds(input, &mut out, false)?;
    let out = out.trim();
    if out.is_empty() {
        return Err(invalid());
    }
    Ok(format!(".book-text {out}"))
}

/// Writes a selector. `inside` is `true` in a function such as `:not()`.
fn compounds(input: &mut Parser, out: &mut String, inside: bool) -> Result<(), Failure> {
    input.skip_whitespace();
    // `html` is outside the text of the chapter, so `html > body p` becomes `.book-body p`.
    let mut after_root = false;
    let mut start = true;
    while let Ok(token) = input.next_including_whitespace().cloned() {
        if after_root && matches!(token, Token::WhiteSpace(_) | Token::Delim('>')) {
            continue;
        }
        match &token {
            Token::WhiteSpace(_) => {
                out.push(' ');
                start = true;
                continue;
            }
            // Without an element before it, the selector would find elements of the app next to the text.
            Token::Delim('>' | '+' | '~') if !inside && (after_root || out.trim().is_empty()) => return Err(invalid()),
            Token::Delim(combinator @ ('>' | '+' | '~')) => {
                out.push(*combinator);
                start = true;
                continue;
            }
            Token::Comma if inside => {
                out.push(',');
                start = true;
                continue;
            }
            Token::Ident(name) if start => match name.to_ascii_lowercase().as_str() {
                "html" => {
                    after_root = true;
                    continue;
                }
                "body" => out.push_str(".book-body"),
                _ => write(out, &Token::Ident(name.to_ascii_lowercase().into())),
            },
            Token::Delim('*') if start => out.push('*'),
            Token::Delim('.') => {
                let name = input.expect_ident_cloned()?;
                identifier(out, ".", &name);
            }
            Token::IDHash(name) => identifier(out, "#", name),
            Token::Colon => {
                let mut double = false;
                let mut next = input.next_including_whitespace()?.clone();
                if next == Token::Colon {
                    double = true;
                    next = input.next_including_whitespace()?.clone();
                }
                let allowed = |name: &str| PSEUDOS.contains(&name.to_ascii_lowercase().as_str());
                match &next {
                    Token::Ident(name) if start && name.eq_ignore_ascii_case("root") => {
                        after_root = true;
                        continue;
                    }
                    Token::Ident(name) if allowed(name) => {
                        out.push_str(if double { "::" } else { ":" });
                        write(out, &next);
                    }
                    Token::Function(name) if allowed(name) => {
                        let _ = write!(out, ":{name}(");
                        let not = name.eq_ignore_ascii_case("not");
                        input.parse_nested_block(|input| {
                            if not {
                                compounds(input, out, true)
                            } else {
                                nth(input, out)
                            }
                        })?;
                        out.push(')');
                    }
                    _ => return Err(invalid()),
                }
            }
            Token::SquareBracketBlock => {
                out.push('[');
                input.parse_nested_block(|input| attribute(input, out))?;
                out.push(']');
            }
            _ => return Err(invalid()),
        }
        start = false;
        after_root = false;
    }
    if after_root {
        out.push_str(".book-body");
    }
    Ok(())
}

fn nth(input: &mut Parser, out: &mut String) -> Result<(), Failure> {
    while let Ok(token) = input.next_including_whitespace().cloned() {
        match token {
            Token::Ident(_) | Token::Number { .. } | Token::Dimension { .. } | Token::Delim('+' | '-') => {
                write(out, &token);
            }
            Token::WhiteSpace(_) => out.push(' '),
            _ => return Err(invalid()),
        }
    }
    Ok(())
}

fn attribute(input: &mut Parser, out: &mut String) -> Result<(), Failure> {
    let name = input.expect_ident_cloned()?.to_ascii_lowercase();
    // The clean HTML has other values for `class` and `id`, and no `epub:type`.
    if !matches!(
        name.as_str(),
        "lang" | "dir" | "title" | "align" | "type" | "start" | "colspan" | "rowspan"
    ) {
        return Err(invalid());
    }
    out.push_str(&name);
    while let Ok(token) = input.next().cloned() {
        match token {
            Token::Ident(_) | Token::QuotedString(_) | Token::Delim('=') => write(out, &token),
            Token::IncludeMatch
            | Token::DashMatch
            | Token::PrefixMatch
            | Token::SuffixMatch
            | Token::SubstringMatch => write(out, &token),
            _ => return Err(invalid()),
        }
    }
    Ok(())
}

fn read_declarations(input: &mut Parser, resolve: Resolve, allowed: &[&str]) -> String {
    let mut out = String::new();
    while !input.is_exhausted() {
        let _ = input.parse_until_after(Delimiter::Semicolon, |input| -> Result<(), Failure> {
            let name = input.expect_ident_cloned()?.to_ascii_lowercase();
            input.expect_colon()?;
            let name = ["-epub-", "-webkit-", "-moz-"]
                .iter()
                .find_map(|prefix| name.strip_prefix(prefix))
                .unwrap_or(&name);
            let name = match name {
                "page-break-before" => "break-before",
                "page-break-after" => "break-after",
                "page-break-inside" => "break-inside",
                name => name,
            };
            if !(allowed.contains(&name) || name.starts_with("break-") && allowed.contains(&"break-before")) {
                return Err(invalid());
            }
            let mut value = String::new();
            match name {
                "src" => sources(input, &mut value, resolve)?,
                // The font of an `@font-face` rule.
                "font-family" if allowed.contains(&"src") => {
                    let family = family(input)?;
                    write(&mut value, &Token::QuotedString(private(&family).into()));
                }
                "font-family" => families(input, &mut value)?,
                "font" => font(input, &mut value, resolve)?,
                name => values(input, &mut value, name, resolve)?,
            }
            let value = value.trim();
            if value.is_empty() {
                return Err(invalid());
            }
            let _ = write!(out, "{name}:{value};");
            Ok(())
        });
    }
    out
}

/// Keeps the fonts of `src` that are in the book.
fn sources(input: &mut Parser, out: &mut String, resolve: Resolve) -> Result<(), Failure> {
    let sources = input.parse_comma_separated_ignoring_errors(|input| -> Result<String, Failure> {
        let mut one = String::new();
        let address = input.expect_url()?.to_string();
        url(&mut one, resolve(&address).ok_or_else(invalid)?);
        if let Ok(function) = input.expect_function().cloned()
            && function.eq_ignore_ascii_case("format")
        {
            let format = input.parse_nested_block(|input| -> Result<String, Failure> {
                Ok(input.expect_ident_or_string()?.to_string())
            })?;
            one.push_str(" format(");
            write(&mut one, &Token::QuotedString(format.into()));
            one.push(')');
        }
        while input.next().is_ok() {}
        Ok(one)
    });
    out.push_str(&sources.join(","));
    Ok(())
}

fn url(out: &mut String, path: String) {
    out.push_str("url(");
    write(out, &Token::QuotedString(format!("paige:{path}").into()));
    out.push(')');
}

/// A font of a book gets a private name. A book font with the name of a system font must not change the app.
fn private(family: &str) -> String {
    format!("b-{family}")
}

/// Reads one name of a font: a text, or words such as `Times New Roman`.
fn family(input: &mut Parser) -> Result<String, Failure> {
    if let Ok(name) = input.try_parse(|input| input.expect_string_cloned()) {
        return Ok(name.to_string());
    }
    let mut name = input.expect_ident_cloned()?.to_string();
    while let Ok(word) = input.try_parse(|input| input.expect_ident_cloned()) {
        name.push(' ');
        name.push_str(&word);
    }
    Ok(name)
}

/// Reads a list of fonts. Each name can be a font of the book or of the system, so both names stay.
fn families(input: &mut Parser, out: &mut String) -> Result<(), Failure> {
    const KEYWORDS: &[&str] = &[
        "serif",
        "sans-serif",
        "monospace",
        "cursive",
        "fantasy",
        "system-ui",
        "ui-serif",
        "ui-sans-serif",
        "ui-monospace",
        "ui-rounded",
        "math",
        "inherit",
        "initial",
        "unset",
        "revert",
    ];
    loop {
        input.skip_whitespace();
        let start = input.position();
        let name = family(input)?;
        let quoted = input.slice_from(start).starts_with(['"', '\'']);
        if !quoted && KEYWORDS.contains(&name.to_ascii_lowercase().as_str()) {
            write(out, &Token::Ident(name.into()));
        } else {
            write(out, &Token::QuotedString(private(&name).into()));
            out.push(',');
            write(out, &Token::QuotedString(name.into()));
        }
        match input.next().cloned() {
            Err(_) => return Ok(()),
            Ok(Token::Comma) => out.push(','),
            Ok(Token::Delim('!')) => return Ok(input.expect_ident_matching("important")?),
            Ok(_) => return Err(invalid()),
        }
    }
}

/// Cleans the `font-family` attribute of a drawing.
pub fn font_family(source: &str) -> Option<String> {
    let mut out = String::new();
    families(&mut Parser::new(source), &mut out).ok()?;
    Some(out)
}

/// `font: italic bold 12px/1.5 "Name", serif`, or one word such as `inherit`.
fn font(input: &mut Parser, out: &mut String, resolve: Resolve) -> Result<(), Failure> {
    const SIZES: &[&str] = &[
        "xx-small", "x-small", "small", "medium", "large", "x-large", "xx-large", "smaller", "larger",
    ];
    let mut size = false;
    while !size {
        let Ok(token) = input.next().cloned() else {
            return Ok(());
        };
        size = match &token {
            Token::Dimension { .. } | Token::Percentage { .. } | Token::Function(_) => true,
            Token::Ident(name) => SIZES.iter().any(|size| name.eq_ignore_ascii_case(size)),
            _ => false,
        };
        value(&token, input, out, "font", resolve)?;
        out.push(' ');
    }
    if input.try_parse(|input| input.expect_delim('/')).is_ok() {
        out.push('/');
        let token = input.next()?.clone();
        value(&token, input, out, "font", resolve)?;
        out.push(' ');
    }
    families(input, out)
}

fn values(input: &mut Parser, out: &mut String, property: &str, resolve: Resolve) -> Result<(), Failure> {
    while let Ok(token) = input.next_including_whitespace().cloned() {
        value(&token, input, out, property, resolve)?;
    }
    Ok(())
}

/// Writes one part of a value.
fn value(token: &Token, input: &mut Parser, out: &mut String, property: &str, resolve: Resolve) -> Result<(), Failure> {
    // Sizes of text follow the size that the reader selected.
    let text_size = matches!(property, "font-size" | "font" | "line-height");
    match token {
        Token::WhiteSpace(_) => out.push(' '),
        Token::Delim('!') => {
            // `!important` would win over the settings of the reader.
            input.expect_ident_matching("important")?;
        }
        Token::UnquotedUrl(address) => url(out, resolve(address).ok_or_else(invalid)?),
        Token::Function(name) if name.eq_ignore_ascii_case("url") => {
            let address = input.parse_nested_block(|input| Ok::<_, Failure>(input.expect_string()?.to_string()))?;
            url(out, resolve(&address).ok_or_else(invalid)?);
        }
        Token::Function(name) if FUNCTIONS.contains(&name.to_ascii_lowercase().as_str()) => {
            let _ = write!(out, "{name}(");
            input.parse_nested_block(|input| values(input, out, property, resolve))?;
            out.push(')');
        }
        Token::ParenthesisBlock => {
            out.push('(');
            input.parse_nested_block(|input| values(input, out, property, resolve))?;
            out.push(')');
        }
        Token::Dimension { value, unit, .. } => {
            let pixels = match unit.to_ascii_lowercase().as_str() {
                "rem" => Some(value * 16.0),
                "px" if text_size => Some(*value),
                "pt" if text_size => Some(value * 4.0 / 3.0),
                _ => None,
            };
            match pixels {
                Some(pixels) => {
                    let _ = write!(out, "calc({} * var(--book-size))", pixels / 16.0);
                }
                None => write(out, token),
            }
        }
        // `center` and `right` have a meaning. The other values follow the setting of the reader.
        Token::Ident(name)
            if property == "text-align"
                && ["justify", "left", "start"]
                    .iter()
                    .any(|value| name.eq_ignore_ascii_case(value)) =>
        {
            out.push_str("var(--book-align)");
        }
        Token::Ident(name) => {
            let scale = match name.to_ascii_lowercase().as_str() {
                "xx-small" => 0.6,
                "x-small" => 0.7,
                "small" => 0.85,
                "medium" => 1.0,
                "large" => 1.2,
                "x-large" => 1.5,
                "xx-large" => 2.0,
                "always" | "page" | "left" | "right" if property.starts_with("break-") => {
                    out.push_str("column");
                    return Ok(());
                }
                "expression" | "behavior" => return Err(invalid()),
                _ => 0.0,
            };
            if property == "font-size" && scale > 0.0 {
                let _ = write!(out, "calc({scale} * var(--book-size))");
            } else {
                write(out, token);
            }
        }
        Token::QuotedString(_) if TEXTS.contains(&property) => write(out, token),
        Token::Number { .. } | Token::Percentage { .. } | Token::Comma => write(out, token),
        Token::Hash(_) | Token::IDHash(_) | Token::Delim('/' | '+' | '-' | '*') => write(out, token),
        // `unicode-range: U+4E00-9FFF`
        Token::Delim('?') if property == "unicode-range" => out.push('?'),
        _ => return Err(invalid()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clean(source: &str) -> String {
        let resolve = |address: &str| super::super::archive::resolve("css/a.css", address).map(|(path, _)| path);
        sheet(source, &resolve).css.trim().to_string()
    }

    #[test]
    fn limits_selectors_to_the_book() {
        let cases = [
            ("p", ".book-text p"),
            ("html, :root", ".book-text .book-body,.book-text .book-body"),
            ("html > body P.a", ".book-text .book-body p.b-a"),
            (
                "body.x #n1 > a:first-child",
                ".book-text .book-body.b-x #b-n1 > a:first-child",
            ),
            (
                "p:not(.a, #b)::first-letter",
                ".book-text p:not(.b-a, #b-b)::first-letter",
            ),
            ("li:nth-child(2n + 1)", ".book-text li:nth-child(2n + 1)"),
            ("p[lang=\"zh\"]", ".book-text p[lang=\"zh\"]"),
        ];
        for (selector, expected) in cases {
            assert_eq!(
                clean(&format!("{selector}{{color:red}}")),
                format!("{expected}{{color:red;}}")
            );
        }
    }

    #[test]
    fn keeps_good_selectors_next_to_wrong_ones() {
        assert_eq!(clean("a:hover, p, [onclick] {color:red}"), ".book-text p{color:red;}");
        assert_eq!(
            clean("..{} p{color:red} @x; b{color:red}"),
            ".book-text p{color:red;}\n.book-text b{color:red;}"
        );
    }

    #[test]
    fn removes_dangerous_values() {
        let outside = |address: &str| super::super::archive::resolve("css/a.css", address).map(|(path, _)| path);
        for declaration in [
            "position:fixed",
            "background:url(https://a.example/x.png)",
            "background:url(\"//a.example/x.png\")",
            "background:URL('data:image/svg+xml,<svg/>')",
            "width:expression(alert(1))",
            "background:image-set('https://a.example/x.png' 1x)",
            "behavior:url(a.htc)",
            "-moz-binding:url(a.xml#x)",
            "color:var(--x)",
            "content:attr(title)",
            "--x:1px",
            "transform:scale(9)",
            "animation:x 1s",
            "z-index:9",
            // An escape or a comment can hide the name of a function or the start of an address.
            r"background:\75rl(https://a.example/x.png)",
            r"background:\75 rl(https://a.example/x.png)",
            r"background:u\72l('https://a.example/x.png')",
            r"background:url(\68ttps://a.example/x.png)",
            r"background:url('\68 ttps://a.example/x.png')",
            r"background:url('\2f\2f a.example/x.png')",
            r"background:\69mage-set('https://a.example/x.png' 1x)",
            r"fill:\75rl(https://a.example/x.svg#a)",
            r"list-style-image:-webkit-image-set(url(https://a.example/x.png) 1x)",
            "background:url/**/(https://a.example/x.png)",
            r"m\61sk:url(https://a.example/x.svg#a)",
            "mask:url(#a)",
            "clip-path:url(https://a.example/x.svg#a)",
        ] {
            assert_eq!(declarations(declaration, &outside), "", "{declaration}");
            assert_eq!(clean(&format!("p{{{declaration}}}")), "", "{declaration}");
        }
        assert_eq!(
            clean("@keyframes a{from{top:0}} @page{margin:0} @import url(https://a.example/x.css);"),
            ""
        );
        assert_eq!(
            clean(
                r"@\69mport \75rl(https://a.example/x.css); @font-face{font-family:F;src:\75rl(https://a.example/f.woff)}"
            ),
            ""
        );
    }

    #[test]
    fn a_value_cannot_close_the_rule() {
        let css = clean(r#"p{content:"</style><script>";color:red} p{font-family:"a\"}*{position:fixed"}"#);
        assert!(css.contains("color:red"));
        assert_eq!(
            clean(r#"p{font-family:a\}b}"#),
            r#".book-text p{font-family:"b-a}b","a}b";}"#
        );
    }

    #[test]
    fn points_to_files_in_the_book() {
        assert_eq!(
            clean("@font-face{font-family:F;src:url(https://a.example/f.woff),url('../f/a b.ttf') format('truetype')}"),
            "@font-face{font-family:\"b-F\";src:url(\"paige:f/a b.ttf\") format(\"truetype\");}"
        );
        assert_eq!(clean("@font-face{font-family:F;src:url(res:///f.ttf)}"), "");
        assert_eq!(
            clean("p{background:url(a\\\".png)}"),
            ".book-text p{background:url(\"paige:css/a\\\".png\");}"
        );
    }

    #[test]
    fn a_selector_cannot_find_elements_next_to_the_text() {
        for selector in ["+ *", "~ *", "> *", "html ~ *", ":root + div", "html>+ *"] {
            assert_eq!(clean(&format!("{selector}{{display:none}}")), "", "{selector}");
        }
        assert_eq!(clean("h1 + p{color:red}"), ".book-text h1 + p{color:red;}");
        assert_eq!(
            clean("html > body > p{color:red}"),
            ".book-text .book-body > p{color:red;}"
        );
    }

    #[test]
    fn fonts_of_a_book_have_a_private_name() {
        assert_eq!(
            clean("@font-face{font-family:PingFang SC;src:url(f.ttf)}"),
            "@font-face{font-family:\"b-PingFang SC\";src:url(\"paige:css/f.ttf\");}"
        );
        let cases = [
            (
                "font-family:Kai Ti , 'A\"b',serif",
                r#"font-family:"b-Kai Ti","Kai Ti","b-A\"b","A\"b",serif;"#,
            ),
            ("font-family:'serif'!important", r#"font-family:"b-serif","serif";"#),
            ("font-family:inherit", "font-family:inherit;"),
            (
                "font:italic bold 16px/1.5 F,sans-serif",
                r#"font:italic bold calc(1 * var(--book-size)) /1.5 "b-F","F",sans-serif;"#,
            ),
            ("font:small-caps 700 120% F", r#"font:small-caps 700 120% "b-F","F";"#),
            ("font:inherit", "font:inherit;"),
            ("font:12px", ""),
            ("font-family:F url(x)", ""),
        ];
        for (source, expected) in cases {
            assert_eq!(declarations(source, &|_| None), expected, "{source}");
        }
    }

    #[test]
    fn text_follows_the_selected_size() {
        assert_eq!(
            clean("p{font-size:12pt!important;margin:1rem 8px}"),
            ".book-text p{font-size:calc(1 * var(--book-size));margin:calc(1 * var(--book-size)) 8px;}"
        );
        assert_eq!(clean("p{font-size:120%}"), ".book-text p{font-size:120%;}");
    }

    #[test]
    fn alignment_follows_the_setting_of_the_reader() {
        assert_eq!(
            clean("p{text-align:left}"),
            ".book-text p{text-align:var(--book-align);}"
        );
        assert_eq!(clean("p{text-align:center}"), ".book-text p{text-align:center;}");
    }

    #[test]
    fn page_breaks_become_column_breaks() {
        assert_eq!(
            clean("h1{page-break-before:always}"),
            ".book-text h1{break-before:column;}"
        );
    }

    #[test]
    fn reads_imports_and_media() {
        let resolve = |address: &str| Some(address.to_string());
        let result = sheet(
            "@import 'a.css'; @import url(b.css) print; @media (min-width: 40em) {p{color:red}}",
            &resolve,
        );
        assert_eq!(result.imports, ["a.css"]);
        assert_eq!(
            result.css.trim(),
            "@media (min-width: 40em){.book-text p{color:red;}\n}"
        );
    }
}

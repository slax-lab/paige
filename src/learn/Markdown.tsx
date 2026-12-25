import type { ReactNode } from "react";

/**
 * Shows the simple Markdown of an answer. An answer is not trusted: HTML stays text, an image is only its description,
 * and a link is only its text and its address. Nothing loads from the network.
 */
export function Markdown({ text }: { text: string }) {
  return <div className="learn-markdown">{blocks(text.replace(/\r\n?/g, "\n").split("\n"))}</div>;
}

const ITEM = /^\s{0,3}(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*$/;
const FENCE = /^\s{0,3}(```|~~~)/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;

function blocks(lines: string[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  const take = (matches: (line: string) => boolean) => {
    const start = at;
    while (at < lines.length && matches(lines[at] ?? "")) at++;
    return lines.slice(start, at);
  };
  while (at < lines.length) {
    const line = lines[at] ?? "";
    const key = at;
    const heading = HEADING.exec(line);
    const item = ITEM.exec(line);
    if (!line.trim() || RULE.test(line)) {
      at++;
    } else if (FENCE.test(line)) {
      at++;
      const code = take((next) => !FENCE.test(next));
      at++;
      out.push(<pre key={key}>{code.join("\n")}</pre>);
    } else if (heading) {
      at++;
      out.push(
        <p key={key} className="learn-markdown-heading">
          {inline(heading[1] ?? "")}
        </p>,
      );
    } else if (QUOTE.test(line)) {
      const quoted = take((next) => QUOTE.test(next)).map((next) => next.replace(QUOTE, ""));
      // One level is enough. It also stops an answer of ten thousand ">" characters.
      out.push(<blockquote key={key}>{lined(quoted)}</blockquote>);
    } else if (item) {
      const items: string[][] = [];
      while (at < lines.length) {
        const next = lines[at] ?? "";
        const found = ITEM.exec(next);
        if (found && !found[1] === !item[1]) items.push([found[2] ?? ""]);
        else if (/^\s+\S/.test(next)) items.at(-1)?.push(next.trim());
        // A blank line between two items does not end the list.
        else if (next.trim() || !ITEM.test(lines[at + 1] ?? "")) break;
        at++;
      }
      const content = items.map((lines, index) => <li key={index}>{lined(lines)}</li>);
      out.push(
        item[1] ? (
          <ol key={key} start={Number(item[1])}>
            {content}
          </ol>
        ) : (
          <ul key={key}>{content}</ul>
        ),
      );
    } else {
      const first = lines[at++] ?? "";
      const rest = take(
        (next) => !!next.trim() && ![HEADING, FENCE, QUOTE, ITEM, RULE].some((pattern) => pattern.test(next)),
      );
      out.push(<p key={key}>{lined([first, ...rest])}</p>);
    }
  }
  return out;
}

function lined(lines: string[]): ReactNode[] {
  return lines.flatMap((line, index) => (index ? [<br key={`br${index}`} />, ...inline(line, `${index}-`)] : inline(line)));
}

/**
 * Code, images, links, bold and italic. The limits keep the search short in a very long line, and two parts that
 * follow each other never match the same character.
 */
const INLINE =
  /(?<code>`[^`]{1,2000}`)|!\[(?<image>[^\]]{0,500})\]\([^)]{0,2000}\)|\[(?<link>[^\]]{1,500})\]\((?<url>[^)\s]{1,2000})(?:\s[^)]{0,200})?\)|\*\*(?<bold>[^*]{1,2000})\*\*|\*(?<italic>[^*\s][^*]{0,2000})\*/g;

function inline(text: string, prefix = ""): ReactNode[] {
  const out: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    out.push(text.slice(end, match.index));
    end = match.index + match[0].length;
    const key = `${prefix}${match.index}`;
    const { code, image, link, url, bold, italic } = match.groups ?? {};
    if (code) out.push(<code key={key}>{code.slice(1, -1)}</code>);
    else if (image !== undefined) out.push(image);
    else if (link) out.push(link === url ? link : `${link} (${url})`);
    else if (bold) out.push(<strong key={key}>{bold}</strong>);
    else if (italic) out.push(<em key={key}>{italic}</em>);
  }
  out.push(text.slice(end));
  return out.filter((part) => part !== "");
}

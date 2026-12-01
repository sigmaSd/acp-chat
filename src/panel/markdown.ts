// Answers as HTML (element.ts, answer.ts): the model's text escaped first, then a little Markdown on it, with
// citations and right-to-left runs marked. Never the model's own HTML: it reads text written by strangers.
// Pure (no DOM), so it's tested in Node.

import type { Cite, Refs } from "./types.ts";

export function escape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * The answer as HTML: the text escaped first, then a little Markdown on it (paragraphs, lists, headings as
 * bold lines, **bold**, *italics*, `code`, fenced code, [links](https://…), bare links) and citations:
 * `[hn/123]` or `[hn/123, hn/456/789]` become numbered links where `cite` knows the ref, and `refs`' words
 * links as written. Paragraphs and list items take the direction of their first words; right-to-left runs
 * are marked (class "rtl") for their font.
 */
export function markdown(text: string, cite: Cite | null, refs: Refs | null = null): string {
  const links = { cite, refs };
  const numbers = new Map<string, number>();
  const parts = text.split(/```[\w-]*\n?([\s\S]*?)(?:```|$)/);
  let html = "";
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (index % 2 === 1) {
      html += `<pre><code>${escape(part.replace(/\n$/, ""))}</code></pre>`;
      continue;
    }
    for (const block of tablesApart(part).split(/\n\s*\n/)) {
      const lines = block.split("\n").filter((line) => line.trim());
      if (lines.length === 0) continue;
      const bullet = /^\s*[-*•]\s+/;
      const numbered = /^\s*\d+[.)]\s+/;
      if (
        lines.length >= 2 &&
        ROW.test(lines[0]!) &&
        RULE.test(lines[1]!) &&
        lines.every((line) => ROW.test(line))
      ) {
        const row = (line: string, tag: string) =>
          `<tr>${cells(line)
            .map((cell) => {
              const dir = directionOf(cell);
              return `<${tag} dir="${dir}">${inline(cell, links, numbers, dir === "rtl")}</${tag}>`;
            })
            .join("")}</tr>`;
        const [head, , ...body] = lines;
        html += `<div class="table"><table><thead>${row(head!, "th")}</thead><tbody>${body
          .map((line) => row(line, "td"))
          .join("")}</tbody></table></div>`;
      } else if (lines.every((line) => bullet.test(line)) || lines.every((line) => numbered.test(line))) {
        // the list runs the way its first item does (its markers on that side); each item its own way
        const marker = lines.every((line) => bullet.test(line)) ? bullet : numbered;
        const items = lines.map((line) => line.replace(marker, ""));
        const tag = marker === bullet ? "ul" : "ol";
        html += `<${tag} dir="${directionOf(items[0]!)}">${items
          .map((item) => {
            const dir = directionOf(item);
            return `<li dir="${dir}">${inline(item, links, numbers, dir === "rtl")}</li>`;
          })
          .join("")}</${tag}>`;
      } else {
        // a quoted line is a block of its own: no line break needed around it
        const dir = directionOf(lines.join(" "));
        const rtl = dir === "rtl";
        const parts = lines.map((line) => {
          const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
          if (heading)
            return { block: false, html: `<strong>${inline(heading[1]!, links, numbers, rtl)}</strong>` };
          if (quoted(line))
            return {
              block: true,
              html: `<span class="quote" dir="rtl">${inline(line, links, numbers, true)}</span>`,
            };
          return { block: false, html: inline(line, links, numbers, rtl) };
        });
        html += `<p dir="${dir}">${parts
          .map(
            (part, index) => (index > 0 && !part.block && !parts[index - 1]!.block ? "<br>" : "") + part.html,
          )
          .join("")}</p>`;
      }
    }
  }
  return html;
}

const REF_TEXT = String.raw`[\w-]+\/[\w-]+(?:\/[\w-]+)?`;
const BRACKETS = String.raw`\[${REF_TEXT}(?:\s*[,;]\s*${REF_TEXT})*\]`;
const REF = new RegExp(REF_TEXT, "g");
const CITATIONS = new RegExp(String.raw`\s*${BRACKETS}(?:\s*${BRACKETS})*`, "g");

/** A table's row (`| a | b |`) and the rule under its head (`|---|:--:|`). */
const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/;

/** A row's cells, trimmed (`\|` stays a bar in its cell). */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/** A list item (`- x`, `* x`, `1. x`). */
const ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;

/**
 * Tables and lists written right after a line of text (no blank line between, as models often do) set apart
 * as blocks of their own, and the text after them too.
 */
function tablesApart(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let kind: "table" | "list" | null = null;
  lines.forEach((line, index) => {
    const blank = !line.trim();
    const tableStarts = kind !== "table" && ROW.test(line) && RULE.test(lines[index + 1] ?? "");
    const next: typeof kind = blank
      ? null
      : tableStarts || (kind === "table" && ROW.test(line))
        ? "table"
        : ITEM.test(line)
          ? "list"
          : // a list item's wrapped line stays with it
            kind === "list" && /^\s{2,}/.test(line)
            ? "list"
            : null;
    if (!blank && next !== kind && out.length > 0 && out.at(-1)!.trim()) out.push("");
    out.push(line);
    kind = blank ? null : next;
  });
  return out.join("\n");
}

/**
 * A line that quotes right-to-left text rather than talks about it: nearly all its letters right-to-left, and
 * vocalized (as scripture is quoted; prose isn't). Shown as a line of its own.
 */
function quoted(line: string): boolean {
  const rtl = line.match(new RegExp(`[${RTL}]`, "g"))?.length ?? 0;
  const ltr = line.replace(/\b\d+:\d+(?:-\d+)?\b/g, "").match(/[A-Za-z]/g)?.length ?? 0;
  const marks = line.match(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0591-\u05C7]/g)?.length ?? 0;
  return rtl >= 8 && ltr <= rtl * 0.1 && marks / rtl >= 0.25;
}

/** Where an answer may link: the web, in a new tab, or a place in the page itself. */
function anchor(href: string, label: string, attributes = ""): string | null {
  if (href.startsWith("#")) return `<a${attributes} href="${escape(href)}">${label}</a>`;
  if (/^https?:\/\//.test(href))
    return `<a${attributes} href="${escape(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  return null;
}

/** Letters of the right-to-left scripts: Hebrew, Arabic, Syriac, Thaana, N'Ko… and their presentation forms. */
const RTL = String.raw`\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF`;
const RTL_RUN = new RegExp(`[${RTL}](?:[${RTL}\\s\\u200C\\u200D]*[${RTL}])?`, "g");

/**
 * Which way a paragraph runs: the way of its first letter, as dir="auto" would decide, but decided here, on
 * the text as written. (dir="auto" skips text in elements with a dir of their own, and the right-to-left runs
 * are such elements: an Arabic paragraph would come out left to right.)
 */
export function directionOf(text: string): "rtl" | "ltr" {
  const first = new RegExp(`[A-Za-z\\u00C0-\\u024F\\u0370-\\u052F]|[${RTL}]`).exec(
    // a link's address isn't its text
    text.replace(/\]\([^)]*\)/g, "]").replace(/https?:\/\/\S+/g, ""),
  );
  return first && !/[A-Za-z\u00C0-\u024F\u0370-\u052F]/.test(first[0]) ? "rtl" : "ltr";
}

/** Vocalized (as scripture is quoted; prose isn't): shown in the page's right-to-left font. */
function vocalized(run: string): boolean {
  const marks = run.match(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0591-\u05C7]/g)?.length ?? 0;
  const letters = run.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0591-\u05C7\s]/g, "").length;
  return letters > 0 && marks / letters >= 0.3;
}

/**
 * A line as HTML. Right-to-left runs are marked (class "ar", which the page's check looks at; "rtl" too when
 * vocalized, for its font). In a left-to-right paragraph they're isolated (dir="rtl"), so an Arabic phrase in
 * English keeps its order; in a right-to-left one they flow with the rest.
 */
function inline(
  line: string,
  { cite, refs }: { cite: Cite | null; refs: Refs | null },
  numbers: Map<string, number>,
  rtl = false,
): string {
  // Code spans are set aside first, so nothing inside them is touched.
  const codes: string[] = [];
  let html = escape(line).replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\uE000${codes.length - 1}\uE000`;
  });
  const links: string[] = [];
  const keep = (anchor: string) => {
    links.push(anchor);
    return `\uE001${links.length - 1}\uE001`;
  };
  html = html
    // already escaped: the href's & is &amp; as it should be
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, href: string) =>
      keep(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`),
    )
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"&]/g, (href) =>
      keep(`<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>`),
    )
    // `[a] [b, c]` is one group of citations, "1, 2, 3", set against the word before it.
    .replace(CITATIONS, (whole: string) => {
      if (!cite) return whole;
      const anchors = whole.match(REF)!.map((ref) => {
        const target = cite(ref);
        if (!target) return null;
        if (!numbers.has(ref)) numbers.set(ref, numbers.size + 1);
        return anchor(
          target.href,
          String(numbers.get(ref)),
          ` class="cite" title="${escape(target.title ?? ref)}"`,
        );
      });
      return anchors.every(Boolean) ? keep(`<sup class="cites">${anchors.join("")}</sup>`) : whole;
    });
  if (refs) {
    const pattern = new RegExp(refs.pattern.source, refs.pattern.flags.replace("g", "") + "g");
    // only in the text between the links and code set aside
    html = html
      .split(/([\uE000\uE001]\d+[\uE000\uE001])/)
      .map((piece, index) =>
        index % 2 === 1
          ? piece
          : piece.replace(pattern, (match: string) => {
              const target = refs.link(match);
              const link =
                target && anchor(target.href, match, target.title ? ` title="${escape(target.title)}"` : "");
              return link ? keep(link) : match;
            }),
      )
      .join("");
  }
  html = html
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/\uE001(\d+)\uE001/g, (_, n: string) => links[Number(n)]!)
    .replace(/\uE000(\d+)\uE000/g, (_, n: string) => codes[Number(n)]!);
  // right-to-left runs, in the text between tags
  return html
    .split(/(<[^>]*>)/)
    .map((piece, index) =>
      index % 2 === 1
        ? piece
        : piece.replace(
            RTL_RUN,
            (run) =>
              `<span class="${vocalized(run) ? "ar rtl" : "ar"}"${rtl ? "" : ' dir="rtl"'}>${run}</span>`,
          ),
    )
    .join("");
}

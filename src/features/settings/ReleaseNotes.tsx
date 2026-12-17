import { Fragment, useMemo, type ReactNode } from "react";
import { Surface } from "../../shared/ui/ios/controls";
import "./release-notes.css";

type TextBlock = { kind: "paragraph"; text: string };
type HeadingBlock = { kind: "heading"; level: number; text: string };
type ListBlock = { kind: "list"; ordered: boolean; start: number; items: NoteBlock[][] };
type NoteBlock = TextBlock | HeadingBlock | ListBlock;
type ListLevel = { indent: number; list: ListBlock };

function appendText(blocks: NoteBlock[], text: string, separate: boolean) {
  const last = blocks[blocks.length - 1];
  if (!separate && last?.kind === "paragraph") last.text += " " + text;
  else blocks.push({ kind: "paragraph", text });
}

function parseNotes(notes: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  const levels: ListLevel[] = [];
  let separate = false;
  for (const line of notes.split(/\r\n?|\n/)) {
    const text = line.trim();
    if (!text) { separate = true; continue; }
    const indent = line.slice(0, line.length - line.trimStart().length).replace(/\t/g, "    ").length;
    const heading = /^(#{1,6})[ \t]+(.+)$/.exec(text);
    if (heading && indent === 0) {
      levels.length = 0;
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2].replace(/[ \t]+#+$/, "") });
      separate = false;
      continue;
    }

    // Bound visual nesting for unusually indented release text, without truncating any items.
    while (levels.length && levels[levels.length - 1].indent > indent) levels.pop();
    const marker = /^(?:(\d{1,9})[.)]|[-+*])[ \t]+(.+)$/.exec(text);
    if (marker) {
      const ordered = !!marker[1];
      let level = levels[levels.length - 1];
      const item: NoteBlock[] = [{ kind: "paragraph", text: marker[2] }];
      if (level?.indent === indent && level.list.ordered !== ordered) {
        levels.pop();
        level = levels[levels.length - 1];
      }
      if (level && (level.indent === indent || levels.length >= 5)) {
        level.list.items.push(item);
      } else {
        const list: ListBlock = { kind: "list", ordered, start: ordered ? Number(marker[1]) : 1, items: [item] };
        const parentItems = level?.list.items;
        (parentItems ? parentItems[parentItems.length - 1] : blocks).push(list);
        levels.push({ indent, list });
      }
      separate = false;
      continue;
    }

    while (levels.length && levels[levels.length - 1].indent >= indent) levels.pop();
    const items = levels[levels.length - 1]?.list.items;
    appendText(items ? items[items.length - 1] : blocks, text, separate);
    separate = false;
  }
  return blocks;
}

/** Render only the inline forms used by our release notes, never HTML or a destination URL. */
function inline(text: string, depth = 0): ReactNode {
  if (depth >= 4) return text;
  const pattern = /\\([\\`*_!\[\]])|(`+)(?!`)([^\n]+?)\2(?!`)|!?\[([^\[\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)|(\*\*|__)(?=\S)([^\n]+?\S|\S)\5|(\*|_)(?=\S)([^\n]+?\S|\S)\7/g;
  const nodes: ReactNode[] = [];
  let offset = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    nodes.push(text.slice(offset, match.index));
    offset = pattern.lastIndex;
    const [raw, escaped, , code, label, strongMark, strong, emMark, emphasis] = match;
    const key = match.index;
    const tag = strongMark || emMark;
    // Avoid treating underscores within plain identifiers as emphasis.
    const intraword = tag?.[0] === "_" && /\w/.test(text[match.index - 1] ?? "") && /\w/.test(text[offset] ?? "");
    if (escaped) nodes.push(escaped);
    else if (code !== undefined) nodes.push(<code key={key}>{code.trim()}</code>);
    else if (label !== undefined) nodes.push(<Fragment key={key}>{inline(label, depth + 1)}</Fragment>);
    else if (intraword) nodes.push(raw);
    else if (strong !== undefined) nodes.push(<strong key={key}>{inline(strong, depth + 1)}</strong>);
    else if (emphasis !== undefined) nodes.push(<em key={key}>{inline(emphasis, depth + 1)}</em>);
  }
  nodes.push(text.slice(offset));
  return nodes;
}

function renderBlocks(blocks: NoteBlock[]): ReactNode {
  return blocks.map((block, index) => {
    if (block.kind === "paragraph") return <p key={index}>{inline(block.text)}</p>;
    if (block.kind === "heading") {
      const Heading = block.level === 1 ? "h3" : block.level === 2 ? "h4" : block.level === 3 ? "h5" : "h6";
      return <Heading key={index} className="release-notes-heading">{inline(block.text)}</Heading>;
    }
    const children = block.items.map((item, i) => <li key={i}>{renderBlocks(item)}</li>);
    return block.ordered ? <ol key={index} start={block.start}>{children}</ol> : <ul key={index}>{children}</ul>;
  });
}

export default function ReleaseNotes({ notes, scrollable = true }: { notes: string; scrollable?: boolean }) {
  const blocks = useMemo(() => parseNotes(notes), [notes]);
  if (!blocks.length) return null;
  return (
    <Surface
      className={scrollable ? "release-notes scroll-y" : "release-notes is-embedded"}
      tabIndex={scrollable ? 0 : undefined}
    >
      {renderBlocks(blocks)}
    </Surface>
  );
}

import * as Automerge from "@automerge/automerge/slim";
import type { CrdtWritePolicy } from "./types.ts";

export type DocsViewMode = "edit" | "split" | "preview";

export interface DocsConfig {
  defaultMode?: DocsViewMode;
  defaultTitle?: string;
  placeholder?: string;
  readOnly?: boolean;
  writePolicy?: CrdtWritePolicy;
  epoch?: number;
}

export interface SharedDocsDoc extends Record<string, unknown> {
  schemaVersion: number;
  title: string;
  content: string;
  lastEditor: Automerge.ImmutableString | string;
}

/**
 * Pre-serialized Automerge 3 initial document
 * (`{ schemaVersion: 1, title: "", content: "", lastEditor: ImmutableString("") }`)
 * following the official Automerge Cookbook "Setting up an initial document structure" pattern.
 */
export const DOCS_GENESIS_BYTES = new Uint8Array([
  133, 111, 74, 131, 172, 138, 120, 105, 0, 170, 1, 1, 16, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 196, 234, 153, 208, 24, 181, 42, 0, 90, 136, 49,
  53, 91, 192, 183, 48, 164, 45, 65, 71, 202, 51, 169, 101, 1, 102, 224, 219,
  91, 172, 136, 91, 7, 1, 2, 3, 2, 19, 2, 35, 2, 53, 11, 64, 2, 86, 2, 8, 21,
  40, 33, 2, 35, 5, 52, 1, 66, 6, 86, 5, 87, 1, 128, 1, 2, 127, 0, 127, 1, 127,
  4, 127, 0, 127, 9, 105, 110, 105, 116, 32, 100, 111, 99, 115, 127, 0, 127, 7,
  124, 7, 99, 111, 110, 116, 101, 110, 116, 10, 108, 97, 115, 116, 69, 100, 105,
  116, 111, 114, 13, 115, 99, 104, 101, 109, 97, 86, 101, 114, 115, 105, 111,
  110, 5, 116, 105, 116, 108, 101, 4, 0, 124, 3, 1, 125, 1, 4, 127, 4, 2, 1,
  127, 4, 124, 0, 6, 20, 0, 1, 4, 0, 0,
]);

export function initDocsDoc(draft: SharedDocsDoc): void {
  draft.schemaVersion = 1;
  draft.title = "";
  draft.content = "";
  draft.lastEditor = new Automerge.ImmutableString("");
}

export function readAtomicString(val: unknown): string {
  if (typeof val === "string") return val;
  if (Automerge.isImmutableString(val)) return val.toString();
  return "";
}

export function readDocText(
  doc: SharedDocsDoc,
  field: "title" | "content"
): string {
  const val = doc?.[field];
  if (typeof val === "string") return val;
  if (val && typeof (val as { toString?: unknown }).toString === "function") {
    return String(val);
  }
  return "";
}

export function readLastEditor(doc: SharedDocsDoc): string {
  return readAtomicString(doc?.lastEditor);
}

export function isValidDocsDoc(raw: unknown): raw is SharedDocsDoc {
  if (!raw || typeof raw !== "object") return false;
  const d = raw as Record<string, unknown>;
  if (typeof d.title !== "string" || typeof d.content !== "string") {
    return false;
  }
  if (
    d.lastEditor !== undefined &&
    typeof d.lastEditor !== "string" &&
    !Automerge.isImmutableString(d.lastEditor)
  ) {
    return false;
  }
  return true;
}

export function resolveDocsDocId(config?: DocsConfig): string {
  const ep = Number(config?.epoch);
  return Number.isInteger(ep) && ep > 1 ? `docs:v${ep}` : "docs";
}

export function resolveDocsWritePolicy(
  config?: DocsConfig,
  appOwner?: string
): CrdtWritePolicy {
  if (
    config?.writePolicy === "owner-only" ||
    config?.writePolicy === "wallet-required" ||
    config?.writePolicy === "anyone"
  ) {
    return config.writePolicy;
  }
  const hasNonZeroOwner =
    Boolean(appOwner) &&
    appOwner!.toLowerCase() !== "0x0000000000000000000000000000000000000000";
  if (config?.readOnly && hasNonZeroOwner) {
    return "owner-only";
  }
  return "anyone";
}

export interface TextSpliceOp {
  index: number;
  deleteCount: number;
  insertText: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Computes a minimal single-range UTF-16 splice transforming `prev` into `next`
 * by trimming their common prefix and suffix without splitting surrogate pairs.
 */
export function computeTextSplice(prev: string, next: string): TextSpliceOp | null {
  if (prev === next) return null;

  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start++;
  }
  if (
    start > 0 &&
    isHighSurrogate(prev.charCodeAt(start - 1)) &&
    (isLowSurrogate(prev.charCodeAt(start)) ||
      isLowSurrogate(next.charCodeAt(start)))
  ) {
    start--;
  }

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }
  if (
    prevEnd < prev.length &&
    isLowSurrogate(prev.charCodeAt(prevEnd)) &&
    ((prevEnd > 0 && isHighSurrogate(prev.charCodeAt(prevEnd - 1))) ||
      (nextEnd > 0 && isHighSurrogate(next.charCodeAt(nextEnd - 1))))
  ) {
    prevEnd++;
    nextEnd++;
  }

  return {
    index: start,
    deleteCount: prevEnd - start,
    insertText: next.slice(start, nextEnd),
  };
}

/**
 * Applies a multi-hunk character-level CRDT text diff via `Automerge.updateText`
 * inside an `Automerge.change` callback, and stores `lastEditor` as an atomic `ImmutableString`.
 */
export function spliceDocField(
  draft: SharedDocsDoc,
  field: "title" | "content",
  nextValue: string,
  editorLabel?: string
): boolean {
  if (typeof draft[field] !== "string") {
    draft[field] = "";
  }
  if (draft[field] === nextValue) {
    return false;
  }

  try {
    Automerge.updateText(
      draft as unknown as Automerge.Doc<SharedDocsDoc>,
      [field],
      nextValue
    );
  } catch {
    draft[field] = nextValue;
  }

  if (editorLabel && readAtomicString(draft.lastEditor) !== editorLabel) {
    draft.lastEditor = new Automerge.ImmutableString(editorLabel);
  }
  return true;
}

/**
 * Adjusts a local cursor/selection range when a remote CRDT update edits `prevText` -> `nextText`
 * so the user's caret stays anchored to the same surrounding text.
 */
export function remapCursorAfterRemoteDiff(
  prevText: string,
  nextText: string,
  selStart: number,
  selEnd: number
): { start: number; end: number } {
  const op = computeTextSplice(prevText, nextText);
  if (!op) return { start: selStart, end: selEnd };

  const delta = op.insertText.length - op.deleteCount;
  const delEnd = op.index + op.deleteCount;

  const mapPos = (pos: number): number => {
    if (pos <= op.index) return pos;
    if (pos >= delEnd) return Math.max(0, pos + delta);
    return op.index + op.insertText.length;
  };

  return {
    start: Math.min(nextText.length, mapPos(selStart)),
    end: Math.min(nextText.length, mapPos(selEnd)),
  };
}

/**
 * Resolves `<textarea>` selection offsets across remote CRDT merges using Automerge's
 * native character-`OpId` cursor API (`Automerge.getCursor` / `getCursorPosition`),
 * preserving exact caret placement even across multi-hunk remote sync batches and emoji.
 * Falls back to `remapCursorAfterRemoteDiff` if `prevDoc`/`nextDoc` are non-Automerge mocks.
 */
export function remapSelectionWithCrdtCursors(
  prevDoc: SharedDocsDoc,
  nextDoc: SharedDocsDoc,
  field: "title" | "content",
  prevText: string,
  nextText: string,
  selStart: number,
  selEnd: number
): { start: number; end: number } {
  if (prevText === nextText) {
    return {
      start: Math.max(0, Math.min(selStart, nextText.length)),
      end: Math.max(0, Math.min(selEnd, nextText.length)),
    };
  }

  try {
    const mapOffset = (rawPos: number): number => {
      if (prevText.length === 0 || rawPos <= 0) {
        if (prevText.length === 0) return 0;
        const cur0 = Automerge.getCursor(
          prevDoc as Automerge.Doc<SharedDocsDoc>,
          [field],
          0,
          "after"
        );
        return Math.max(
          0,
          Math.min(
            nextText.length,
            Automerge.getCursorPosition(
              nextDoc as Automerge.Doc<SharedDocsDoc>,
              [field],
              cur0
            )
          )
        );
      }

      if (rawPos >= prevText.length) {
        const endsWithPair =
          prevText.length >= 2 &&
          isLowSurrogate(prevText.charCodeAt(prevText.length - 1)) &&
          isHighSurrogate(prevText.charCodeAt(prevText.length - 2));
        const lastCharStart = prevText.length - (endsWithPair ? 2 : 1);
        const curBefore = Automerge.getCursor(
          prevDoc as Automerge.Doc<SharedDocsDoc>,
          [field],
          lastCharStart,
          "before"
        );
        const curAfter = Automerge.getCursor(
          prevDoc as Automerge.Doc<SharedDocsDoc>,
          [field],
          lastCharStart,
          "after"
        );
        const posBefore = Automerge.getCursorPosition(
          nextDoc as Automerge.Doc<SharedDocsDoc>,
          [field],
          curBefore
        );
        const posAfter = Automerge.getCursorPosition(
          nextDoc as Automerge.Doc<SharedDocsDoc>,
          [field],
          curAfter
        );
        if (posBefore === posAfter) {
          const nextHasPair =
            posAfter + 1 < nextText.length &&
            isHighSurrogate(nextText.charCodeAt(posAfter)) &&
            isLowSurrogate(nextText.charCodeAt(posAfter + 1));
          return Math.min(nextText.length, posAfter + (nextHasPair ? 2 : 1));
        }
        return Math.max(0, Math.min(nextText.length, posAfter));
      }

      let clamped = rawPos;
      if (
        clamped > 0 &&
        isLowSurrogate(prevText.charCodeAt(clamped)) &&
        isHighSurrogate(prevText.charCodeAt(clamped - 1))
      ) {
        clamped--;
      }
      const cur = Automerge.getCursor(
        prevDoc as Automerge.Doc<SharedDocsDoc>,
        [field],
        clamped,
        "after"
      );
      const resolved = Automerge.getCursorPosition(
        nextDoc as Automerge.Doc<SharedDocsDoc>,
        [field],
        cur
      );
      return Math.max(0, Math.min(nextText.length, resolved));
    };

    const start = mapOffset(selStart);
    const end = selEnd === selStart ? start : Math.max(start, mapOffset(selEnd));
    return { start, end };
  } catch {
    return remapCursorAfterRemoteDiff(prevText, nextText, selStart, selEnd);
  }
}

export type ToolbarAction =
  | "bold"
  | "italic"
  | "code"
  | "h1"
  | "h2"
  | "bullet"
  | "ordered"
  | "checklist"
  | "quote"
  | "codeblock"
  | "link"
  | "hr";

export function applyToolbarAction(
  text: string,
  selStart: number,
  selEnd: number,
  action: ToolbarAction
): { nextText: string; nextStart: number; nextEnd: number } {
  const start = Math.max(0, Math.min(selStart, text.length));
  const end = Math.max(start, Math.min(selEnd, text.length));
  const selected = text.slice(start, end);

  const wrapInline = (before: string, after: string, fallback: string) => {
    const inner = selected || fallback;
    const replacement = `${before}${inner}${after}`;
    const nextText = text.slice(0, start) + replacement + text.slice(end);
    return {
      nextText,
      nextStart: start + before.length,
      nextEnd: start + before.length + inner.length,
    };
  };

  const prefixLines = (prefix: string, fallback: string) => {
    const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const rawLineEnd = text.indexOf("\n", end);
    const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd;
    const block = text.slice(lineStart, lineEnd);
    if (!block) {
      const updated = `${prefix}${fallback}`;
      const nextText = text.slice(0, lineStart) + updated + text.slice(lineEnd);
      return {
        nextText,
        nextStart: lineStart + prefix.length,
        nextEnd: lineStart + updated.length,
      };
    }
    const lines = block.split("\n");
    const updated = lines
      .map((line, idx) => {
        const p = prefix === "1. " ? `${idx + 1}. ` : prefix;
        return line.startsWith(p) ? line.slice(p.length) : `${p}${line}`;
      })
      .join("\n");
    const nextText = text.slice(0, lineStart) + updated + text.slice(lineEnd);
    return {
      nextText,
      nextStart: lineStart,
      nextEnd: lineStart + updated.length,
    };
  };

  switch (action) {
    case "bold":
      return wrapInline("**", "**", "bold text");
    case "italic":
      return wrapInline("*", "*", "italic text");
    case "code":
      return wrapInline("`", "`", "code");
    case "h1":
      return prefixLines("# ", "Heading");
    case "h2":
      return prefixLines("## ", "Section");
    case "bullet":
      return prefixLines("- ", "List item");
    case "ordered":
      return prefixLines("1. ", "List item");
    case "checklist":
      return prefixLines("- [ ] ", "Task item");
    case "quote":
      return prefixLines("> ", "Quote");
    case "codeblock": {
      const inner = selected || "const hello = 'world';";
      const prefix = start > 0 && text[start - 1] !== "\n" ? "\n```\n" : "```\n";
      const suffix = end < text.length && text[end] !== "\n" ? "\n```\n" : "\n```";
      const nextText = text.slice(0, start) + prefix + inner + suffix + text.slice(end);
      return {
        nextText,
        nextStart: start + prefix.length,
        nextEnd: start + prefix.length + inner.length,
      };
    }
    case "link": {
      const label = selected || "link text";
      const urlPlaceholder = "https://";
      const replacement = `[${label}](${urlPlaceholder})`;
      const nextText = text.slice(0, start) + replacement + text.slice(end);
      const urlStart = start + label.length + 3;
      return {
        nextText,
        nextStart: urlStart,
        nextEnd: urlStart + urlPlaceholder.length,
      };
    }
    case "hr": {
      const insert =
        (start > 0 && text[start - 1] !== "\n" ? "\n" : "") + "\n---\n\n";
      const nextText = text.slice(0, start) + insert + text.slice(end);
      const caret = start + insert.length;
      return { nextText, nextStart: caret, nextEnd: caret };
    }
  }
}

/**
 * Toggles a Markdown checklist checkbox on the given 0-based source line index.
 */
export function toggleChecklistLine(text: string, lineIndex: number): string {
  const lines = text.split("\n");
  if (lineIndex < 0 || lineIndex >= lines.length) return text;
  const rawLine = lines[lineIndex];
  const hasCr = rawLine.endsWith("\r");
  const line = hasCr ? rawLine.slice(0, -1) : rawLine;
  const cr = hasCr ? "\r" : "";
  const unchecked = line.match(/^(\s*[-*]\s+)\[ \](\s*.*)$/);
  if (unchecked) {
    lines[lineIndex] = `${unchecked[1]}[x]${unchecked[2]}${cr}`;
    return lines.join("\n");
  }
  const checked = line.match(/^(\s*[-*]\s+)\[[xX]\](\s*.*)$/);
  if (checked) {
    lines[lineIndex] = `${checked[1]}[ ]${checked[2]}${cr}`;
    return lines.join("\n");
  }
  return text;
}

/*//////////////////////////////////////////////////////////////
              SAFE ZERO-DEP MARKDOWN AST PARSER
//////////////////////////////////////////////////////////////*/

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "strike"; children: InlineToken[] }
  | { type: "code"; text: string }
  | { type: "link"; label: string; href: string };

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "quote"; lines: string[] }
  | { type: "hr" }
  | {
      type: "list";
      ordered: boolean;
      items: Array<{ text: string; checked?: boolean; lineIndex: number }>;
    }
  | { type: "paragraph"; text: string };

export function sanitizeMarkdownUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function parseInlineTokens(input: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let i = 0;
  let plain = "";

  const flushPlain = () => {
    if (plain) {
      tokens.push({ type: "text", text: plain });
      plain = "";
    }
  };

  while (i < input.length) {
    // Inline code: `...`
    if (input[i] === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1) {
        flushPlain();
        tokens.push({ type: "code", text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Link: [label](url)
    if (input[i] === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket > i + 1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = input.slice(i + 1, closeBracket);
          const rawUrl = input.slice(closeBracket + 2, closeParen);
          const safeHref = sanitizeMarkdownUrl(rawUrl);
          if (safeHref) {
            flushPlain();
            tokens.push({ type: "link", label, href: safeHref });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold: **...**
    if (input[i] === "*" && input[i + 1] === "*") {
      const end = input.indexOf("**", i + 2);
      if (end > i + 2) {
        flushPlain();
        tokens.push({
          type: "bold",
          children: parseInlineTokens(input.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Strikethrough: ~~...~~
    if (input[i] === "~" && input[i + 1] === "~") {
      const end = input.indexOf("~~", i + 2);
      if (end > i + 2) {
        flushPlain();
        tokens.push({
          type: "strike",
          children: parseInlineTokens(input.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Italic: *...* (disallow leading/trailing space so "5 * 3 and **bold**" stays plain)
    if (input[i] === "*" && input[i + 1] !== "*" && input[i + 1] !== " ") {
      let searchFrom = i + 1;
      let end = -1;
      while (searchFrom < input.length) {
        const candidate = input.indexOf("*", searchFrom);
        if (candidate === -1) break;
        if (input[candidate + 1] === "*") {
          const boldClose = input.indexOf("**", candidate + 2);
          if (boldClose !== -1) {
            searchFrom = boldClose + 2;
            continue;
          }
        }
        if (input[candidate - 1] !== " ") {
          end = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (end > i + 1) {
        flushPlain();
        tokens.push({
          type: "italic",
          children: parseInlineTokens(input.slice(i + 1, end)),
        });
        i = end + 1;
        continue;
      }
    }

    plain += input[i++];
  }

  flushPlain();
  return tokens;
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^```(.*)$/);
    if (fence) {
      const lang = fence[1].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // skip closing fence
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Heading (# .. ######), including empty headings mid-typing (e.g. "# ")
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        text: heading[2].trim(),
      });
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    // Unordered or checklist list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: Array<{ text: string; checked?: boolean; lineIndex: number }> = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const taskMatch = lines[i].match(/^\s*[-*]\s+\[([ xX])\]\s*(.*)$/);
        if (taskMatch) {
          items.push({
            checked: taskMatch[1].toLowerCase() === "x",
            text: taskMatch[2],
            lineIndex: i,
          });
        } else {
          items.push({
            text: lines[i].replace(/^\s*[-*]\s+/, ""),
            lineIndex: i,
          });
        }
        i++;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ text: string; lineIndex: number }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push({
          text: lines[i].replace(/^\s*\d+\.\s+/, ""),
          lineIndex: i,
        });
        i++;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (always consume at least the current line so the parser can never stall)
    const paraLines: string[] = [];
    do {
      paraLines.push(lines[i]);
      i++;
    } while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    );
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

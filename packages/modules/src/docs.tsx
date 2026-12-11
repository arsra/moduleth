import { render, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AppContext, ModuleDefinition } from "@moduleth/core";
import {
  DOCS_GENESIS_BYTES,
  applyToolbarAction,
  countWords,
  isValidDocsDoc,
  parseInlineTokens,
  parseMarkdownBlocks,
  readDocText,
  readLastEditor,
  remapSelectionWithCrdtCursors,
  resolveDocsDocId,
  resolveDocsWritePolicy,
  spliceDocField,
  toggleChecklistLine,
  type DocsConfig,
  type DocsViewMode,
  type InlineToken,
  type SharedDocsDoc,
  type ToolbarAction,
} from "./docs-model.ts";
import type {
  CrdtDocHandle,
  CrdtService,
  TransportService,
  TransportStatus,
} from "./types.ts";

function renderInlineTokens(tokens: InlineToken[]): ComponentChildren {
  return tokens.map((tok, idx) => {
    switch (tok.type) {
      case "text":
        return tok.text;
      case "bold":
        return <strong key={idx}>{renderInlineTokens(tok.children)}</strong>;
      case "italic":
        return <em key={idx}>{renderInlineTokens(tok.children)}</em>;
      case "strike":
        return <del key={idx}>{renderInlineTokens(tok.children)}</del>;
      case "code":
        return (
          <code
            key={idx}
            style={{
              padding: "0.1rem 0.35rem",
              borderRadius: "0.28rem",
              background: "rgba(139,149,171,0.16)",
              fontSize: "0.86em",
            }}
          >
            {tok.text}
          </code>
        );
      case "link":
        return (
          <a
            key={idx}
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--accent)", textDecoration: "underline" }}
          >
            {tok.label}
          </a>
        );
    }
  });
}

function renderParagraphLines(text: string): ComponentChildren {
  const lines = text.split("\n");
  return lines.map((line, idx) => (
    <span key={idx}>
      {idx > 0 && <br />}
      {renderInlineTokens(parseInlineTokens(line))}
    </span>
  ));
}

function MarkdownPreview({
  content,
  readOnly,
  showEditor,
  onToggleTask,
}: {
  content: string;
  readOnly: boolean;
  showEditor: boolean;
  onToggleTask: (lineIndex: number) => void;
}) {
  const blocks = parseMarkdownBlocks(content);
  if (blocks.length === 0) {
    return (
      <div style={{ color: "var(--muted)", fontSize: "0.86rem", fontStyle: "italic" }}>
        {readOnly
          ? "No content published in this document yet."
          : showEditor
          ? "Nothing written yet. Start typing Markdown on the left or use the toolbar above."
          : "Nothing written yet. Switch to Edit or Split mode to start writing."}
      </div>
    );
  }

  return (
    <div style={{ display: "grid", gap: "0.65rem", lineHeight: 1.62, fontSize: "0.9rem" }}>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const sizes: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
              1: "1.45rem",
              2: "1.2rem",
              3: "1.02rem",
              4: "0.94rem",
              5: "0.88rem",
              6: "0.83rem",
            };
            const style = {
              margin: idx === 0 ? "0 0 0.15rem" : "0.35rem 0 0.1rem",
              fontSize: sizes[block.level],
              fontWeight: 700,
              lineHeight: 1.3,
              borderBottom:
                block.level <= 2 ? "1px solid var(--border)" : undefined,
              paddingBottom: block.level <= 2 ? "0.25rem" : undefined,
            };
            const kids = block.text
              ? renderInlineTokens(parseInlineTokens(block.text))
              : "\u00a0";
            if (block.level === 1) return <h1 key={idx} style={style}>{kids}</h1>;
            if (block.level === 2) return <h2 key={idx} style={style}>{kids}</h2>;
            if (block.level === 3) return <h3 key={idx} style={style}>{kids}</h3>;
            if (block.level === 4) return <h4 key={idx} style={style}>{kids}</h4>;
            if (block.level === 5) return <h5 key={idx} style={style}>{kids}</h5>;
            return <h6 key={idx} style={style}>{kids}</h6>;
          }
          case "hr":
            return (
              <hr
                key={idx}
                style={{
                  border: 0,
                  borderTop: "1px solid var(--border)",
                  margin: "0.35rem 0",
                }}
              />
            );
          case "code":
            return (
              <pre
                key={idx}
                style={{
                  margin: 0,
                  padding: "0.7rem 0.85rem",
                  borderRadius: "0.45rem",
                  border: "1px solid var(--border)",
                  background: "var(--panel)",
                  overflowX: "auto",
                  fontSize: "0.8rem",
                  lineHeight: 1.5,
                }}
              >
                <code>{block.code}</code>
              </pre>
            );
          case "quote":
            return (
              <blockquote
                key={idx}
                style={{
                  margin: 0,
                  padding: "0.35rem 0.85rem",
                  borderLeft: "3px solid var(--accent)",
                  background: "rgba(91,140,255,0.06)",
                  borderRadius: "0 0.35rem 0.35rem 0",
                  color: "var(--muted)",
                }}
              >
                {renderParagraphLines(block.lines.join("\n"))}
              </blockquote>
            );
          case "list": {
            const listStyle = {
              margin: 0,
              paddingLeft: block.items.some((it) => it.checked !== undefined)
                ? "0.35rem"
                : "1.35rem",
              display: "grid",
              gap: "0.3rem",
            };
            const children = block.items.map((item, j) =>
              item.checked !== undefined ? (
                <li
                  key={j}
                  style={{
                    listStyle: "none",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "0.45rem",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={item.checked}
                    disabled={readOnly}
                    onChange={() => onToggleTask(item.lineIndex)}
                    style={{ marginTop: "0.28rem", cursor: readOnly ? "default" : "pointer" }}
                  />
                  <span
                    style={{
                      textDecoration: item.checked ? "line-through" : undefined,
                      color: item.checked ? "var(--muted)" : undefined,
                    }}
                  >
                    {renderInlineTokens(parseInlineTokens(item.text))}
                  </span>
                </li>
              ) : (
                <li key={j}>{renderInlineTokens(parseInlineTokens(item.text))}</li>
              )
            );
            return block.ordered ? (
              <ol key={idx} style={listStyle}>
                {children}
              </ol>
            ) : (
              <ul key={idx} style={listStyle}>
                {children}
              </ul>
            );
          }
          case "paragraph":
            return (
              <p key={idx} style={{ margin: 0 }}>
                {renderParagraphLines(block.text)}
              </p>
            );
        }
      })}
    </div>
  );
}

const TOOLBAR_ITEMS: ReadonlyArray<{
  action: ToolbarAction;
  label: string;
  title: string;
}> = [
  { action: "bold", label: "B", title: "Bold (Ctrl/Cmd+B)" },
  { action: "italic", label: "I", title: "Italic (Ctrl/Cmd+I)" },
  { action: "code", label: "</>", title: "Inline code" },
  { action: "h1", label: "H1", title: "Heading 1" },
  { action: "h2", label: "H2", title: "Heading 2" },
  { action: "bullet", label: "• List", title: "Bullet list" },
  { action: "ordered", label: "1. List", title: "Numbered list" },
  { action: "checklist", label: "☑ Task", title: "Checklist item" },
  { action: "quote", label: "❝", title: "Blockquote" },
  { action: "codeblock", label: "Code", title: "Code block" },
  { action: "link", label: "Link", title: "Link (Ctrl/Cmd+K)" },
  { action: "hr", label: "—", title: "Divider" },
];

function syncTextareaSelection(
  el: HTMLTextAreaElement | null,
  nextVal: string,
  start: number,
  end: number,
  shouldFocus = false
) {
  if (!el) return;
  const prevScroll = el.scrollTop;
  if (el.value !== nextVal) {
    el.value = nextVal;
  }
  if (shouldFocus && document.activeElement !== el) {
    el.focus();
  }
  if (shouldFocus || document.activeElement === el) {
    el.setSelectionRange(start, end);
  }
  el.scrollTop = prevScroll;
}

function DocsView({
  ctx,
  handle,
  transport,
}: {
  ctx: AppContext<DocsConfig>;
  handle: CrdtDocHandle<SharedDocsDoc>;
  transport?: TransportService;
}) {
  const [, bumpIdentity] = useState(0);
  const writePolicy = resolveDocsWritePolicy(ctx.config, ctx.boot.owner);
  const linkedWallet = ctx.identity.delegation?.wallet.toLowerCase();
  const isOwner =
    Boolean(linkedWallet) && linkedWallet === ctx.boot.owner.toLowerCase();
  const policyBlocked =
    (writePolicy === "wallet-required" && !linkedWallet) ||
    (writePolicy === "owner-only" && !isOwner);
  const readOnly = Boolean(ctx.config.readOnly) || policyBlocked;
  const initialMode: DocsViewMode = readOnly
    ? "preview"
    : ctx.config.defaultMode === "edit" ||
      ctx.config.defaultMode === "preview" ||
      ctx.config.defaultMode === "split"
    ? ctx.config.defaultMode
    : "split";

  const [mode, setMode] = useState<DocsViewMode>(initialMode);
  const [title, setTitle] = useState<string>(() =>
    readDocText(handle.getDoc(), "title")
  );
  const [content, setContent] = useState<string>(() =>
    readDocText(handle.getDoc(), "content")
  );
  const [lastEditor, setLastEditor] = useState<string>(
    () => readLastEditor(handle.getDoc())
  );
  const [transportStatus, setTransportStatus] = useState<TransportStatus | null>(
    () => (transport ? transport.getStatus() : null)
  );
  const [copied, setCopied] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const docRef = useRef<SharedDocsDoc>(handle.getDoc());
  const contentRef = useRef<string>(content);
  contentRef.current = content;

  useEffect(() => {
    const syncFromDoc = (
      doc: SharedDocsDoc,
      source: "local" | "remote" | "storage" | "tab" | "mount"
    ) => {
      const prevDoc = docRef.current;
      docRef.current = doc;
      const nextTitle = readDocText(doc, "title");
      const nextContent = readDocText(doc, "content");
      const prevContent = contentRef.current;
      contentRef.current = nextContent;

      const ta = textareaRef.current;
      if (source === "remote" && ta && document.activeElement === ta) {
        const remapped = remapSelectionWithCrdtCursors(
          prevDoc,
          doc,
          "content",
          prevContent,
          nextContent,
          ta.selectionStart,
          ta.selectionEnd
        );
        syncTextareaSelection(ta, nextContent, remapped.start, remapped.end);
      }

      setTitle(nextTitle);
      setContent(nextContent);
      setLastEditor(readLastEditor(doc));
    };

    const unsubDoc = handle.subscribe((doc, meta) => {
      syncFromDoc(doc, meta.source);
    });
    // Catch any fast P2P/storage update that landed between initial render and effect subscription
    syncFromDoc(handle.getDoc(), "mount");
    const unsubTransport = transport?.onStatusChange(setTransportStatus);
    const unsubIdentity = ctx.identity.onChange(() =>
      bumpIdentity((n) => n + 1)
    );
    return () => {
      unsubDoc();
      unsubTransport?.();
      unsubIdentity();
    };
  }, [handle, transport, ctx.identity]);

  function commitField(field: "title" | "content", nextVal: string) {
    if (readOnly) return;
    if (field === "content") {
      contentRef.current = nextVal;
    }
    const editor = ctx.identity.getDisplayName();
    handle.change((draft) => {
      spliceDocField(draft, field, nextVal, editor);
    });
  }

  function handleToolbar(action: ToolbarAction) {
    if (readOnly) return;
    const ta = textareaRef.current;
    const cur = contentRef.current;
    const selStart = ta ? ta.selectionStart : cur.length;
    const selEnd = ta ? ta.selectionEnd : cur.length;
    const { nextText, nextStart, nextEnd } = applyToolbarAction(
      cur,
      selStart,
      selEnd,
      action
    );
    commitField("content", nextText);
    if (mode === "preview") {
      setMode("split");
      requestAnimationFrame(() => {
        syncTextareaSelection(
          textareaRef.current,
          nextText,
          nextStart,
          nextEnd,
          true
        );
      });
    } else {
      syncTextareaSelection(ta, nextText, nextStart, nextEnd, true);
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (readOnly) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "b") {
      e.preventDefault();
      handleToolbar("bold");
    } else if (mod && e.key.toLowerCase() === "i") {
      e.preventDefault();
      handleToolbar("italic");
    } else if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      handleToolbar("link");
    } else if (e.key === "Tab") {
      e.preventDefault();
      const ta = textareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const cur = contentRef.current;
      const next = cur.slice(0, start) + "  " + cur.slice(end);
      commitField("content", next);
      syncTextareaSelection(ta, next, start + 2, start + 2);
    }
  }

  function handleToggleTask(lineIndex: number) {
    if (readOnly) return;
    const next = toggleChecklistLine(contentRef.current, lineIndex);
    if (next !== contentRef.current) {
      commitField("content", next);
    }
  }

  function handleExportMarkdown() {
    const cleanTitle = (title || ctx.config.defaultTitle || "shared-doc").trim();
    const md = title.trim() ? `# ${title.trim()}\n\n${content}` : content;
    const slug =
      cleanTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "shared-doc";
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleCopyMarkdown() {
    try {
      const md = title.trim() ? `# ${title.trim()}\n\n${content}` : content;
      await navigator.clipboard.writeText(md);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  const peerCount = transportStatus?.peerIds.length ?? 0;
  const isGated = transportStatus?.state === "gated";
  const words = countWords(content);

  const showEditor = !readOnly && (mode === "edit" || mode === "split");
  const showPreview = readOnly || mode === "preview" || mode === "split";

  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
      }}
    >
      {/* Document Title + View Mode + Sync Status Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.65rem",
          padding: "0.55rem 0.9rem",
          borderBottom: "1px solid var(--border)",
          background: "var(--panel)",
          flexWrap: "wrap",
        }}
      >
        <input
          type="text"
          value={title}
          disabled={readOnly}
          onInput={(e) =>
            commitField("title", (e.target as HTMLInputElement).value)
          }
          placeholder={ctx.config.defaultTitle || "Untitled Shared Doc"}
          style={{
            flex: "1 1 200px",
            minWidth: "160px",
            border: "1px solid transparent",
            borderRadius: "0.4rem",
            padding: "0.28rem 0.45rem",
            background: "transparent",
            color: "var(--text)",
            fontSize: "0.98rem",
            fontWeight: 650,
            outline: "none",
          }}
        />

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.45rem",
            flexWrap: "wrap",
          }}
        >
          {!readOnly && (
            <div
              style={{
                display: "inline-flex",
                border: "1px solid var(--border)",
                borderRadius: "0.42rem",
                overflow: "hidden",
              }}
            >
              {(["edit", "split", "preview"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(m)}
                  style={{
                    border: 0,
                    padding: "0.24rem 0.55rem",
                    cursor: "pointer",
                    fontSize: "0.73rem",
                    fontWeight: mode === m ? 650 : 500,
                    background:
                      mode === m ? "rgba(91,140,255,0.2)" : "transparent",
                    color: mode === m ? "#a9c5ff" : "var(--muted)",
                    textTransform: "capitalize",
                  }}
                >
                  {m}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            class="mth-btn"
            onClick={() => void handleCopyMarkdown()}
            style={{ fontSize: "0.73rem", padding: "0.24rem 0.55rem" }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            class="mth-btn"
            onClick={handleExportMarkdown}
            style={{ fontSize: "0.73rem", padding: "0.24rem 0.55rem" }}
          >
            Export .md
          </button>
        </div>
      </div>

      {/* Formatting Toolbar & Sync Status Bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.35rem",
          padding: "0.4rem 0.9rem",
          borderBottom: "1px solid var(--border)",
          background: "rgba(19, 23, 34, 0.72)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", gap: "0.28rem", flexWrap: "wrap" }}>
          {showEditor ? (
            TOOLBAR_ITEMS.map((item) => (
              <button
                key={item.action}
                type="button"
                class="mth-btn"
                title={item.title}
                onClick={() => handleToolbar(item.action)}
                style={{
                  fontSize: "0.72rem",
                  padding: "0.2rem 0.48rem",
                  fontWeight: item.action === "bold" ? 700 : 500,
                  fontStyle: item.action === "italic" ? "italic" : undefined,
                  fontFamily:
                    item.action === "code" ? "ui-monospace, monospace" : undefined,
                }}
              >
                {item.label}
              </button>
            ))
          ) : (
            <span style={{ fontSize: "0.72rem", color: "var(--muted)" }}>
              {readOnly ? "Read-only preview" : "Markdown preview"}
            </span>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.6rem",
            fontSize: "0.72rem",
            color: "var(--muted)",
          }}
        >
          <span>
            {words} {words === 1 ? "word" : "words"}
          </span>
          {lastEditor && <span>Last edit: {lastEditor}</span>}
          <span
            style={{
              color: isGated
                ? "var(--muted)"
                : peerCount > 0
                ? "#4ade80"
                : "#9ec0ff",
            }}
          >
            {isGated
              ? "Offline (local IndexedDB)"
              : peerCount > 0
              ? `CRDT live · ${peerCount} ${peerCount === 1 ? "peer" : "peers"}`
              : "CRDT ready · 0 peers"}
          </span>
        </div>
      </div>

      {/* Editor & Preview Panes */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns:
            showEditor && showPreview
              ? "repeat(auto-fit, minmax(300px, 1fr))"
              : "1fr",
          overflow: "hidden",
        }}
      >
        {showEditor && (
          <textarea
            ref={textareaRef}
            value={content}
            onInput={(e) =>
              commitField("content", (e.target as HTMLTextAreaElement).value)
            }
            onKeyDown={(e) => handleKeyDown(e as unknown as KeyboardEvent)}
            placeholder={
              ctx.config.placeholder ||
              "Write collaboratively in Markdown…\n\n# Shared Notes\n- [ ] Real-time Automerge CRDT sync over WebRTC\n- **Bold**, *italic*, `code`, quotes, and links"
            }
            spellcheck
            style={{
              width: "100%",
              height: "100%",
              boxSizing: "border-box",
              border: 0,
              borderRight: showPreview ? "1px solid var(--border)" : undefined,
              padding: "1rem 1.15rem",
              background: "var(--bg)",
              color: "var(--text)",
              fontFamily:
                "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: "0.86rem",
              lineHeight: 1.6,
              resize: "none",
              outline: "none",
              overflowY: "auto",
            }}
          />
        )}

        {showPreview && (
          <div
            style={{
              height: "100%",
              boxSizing: "border-box",
              padding: "1rem 1.25rem",
              overflowY: "auto",
              background: "var(--bg)",
            }}
          >
            <div style={{ maxWidth: "740px", margin: "0 auto" }}>
              <MarkdownPreview
                content={content}
                readOnly={readOnly}
                showEditor={showEditor}
                onToggleTask={handleToggleTask}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

let activeDocsHandle: CrdtDocHandle<SharedDocsDoc> | null = null;
let activeDocsKey = "";

const docsModule: ModuleDefinition<DocsConfig> = {
  id: "official/docs",
  async setup(ctx) {
    const docId = resolveDocsDocId(ctx.config);
    const writePolicy = resolveDocsWritePolicy(ctx.config, ctx.boot.owner);
    const nextKey = `${docId}:${writePolicy}`;
    if (!activeDocsHandle || activeDocsKey !== nextKey) {
      const crdt = await ctx.services.waitFor<CrdtService>("crdt", 15_000);
      activeDocsHandle = await crdt.openDocument<SharedDocsDoc>(docId, {
        genesisBytes: DOCS_GENESIS_BYTES,
        validator: isValidDocsDoc,
        writePolicy,
      });
      activeDocsKey = nextKey;
    }
  },
  slots: {
    tab: {
      label: "Docs",
      mount(el, ctx) {
        if (!activeDocsHandle) {
          el.innerHTML = `<div class="mth-err">Docs requires an active CAP_CRDT provider (official/automerge).</div>`;
          return;
        }
        const transport = ctx.services.use<TransportService>("transport");
        render(
          <DocsView ctx={ctx} handle={activeDocsHandle} transport={transport} />,
          el
        );
        return () => render(null, el);
      },
    },
  },
};

export default docsModule;

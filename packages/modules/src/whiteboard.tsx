import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AppContext, ModuleDefinition } from "@moduleth/core";
import {
  WHITEBOARD_GENESIS_BYTES,
  addStrokeToDoc,
  clearWhiteboardDoc,
  eraseStrokeById,
  getOrderedStrokes,
  hitTestStroke,
  isValidWhiteboardDoc,
  resolveWhiteboardDocId,
  resolveWhiteboardWritePolicy,
  undoLastAuthorStroke,
  type WhiteboardConfig,
  type WhiteboardDoc,
  type WhiteboardShapeKind,
  type WhiteboardStroke,
  type WhiteboardTool,
} from "./whiteboard-model.ts";
import type {
  CrdtDocHandle,
  CrdtService,
  TransportService,
  TransportStatus,
} from "./types.ts";

const SWATCH_COLORS = [
  "#5b8cff",
  "#4ade80",
  "#f59e0b",
  "#ff6b6b",
  "#c084fc",
  "#22d3ee",
  "#f8fafc",
];

const WIDTH_PRESETS = [2, 4, 8, 14];

function drawStrokeOnContext(
  c: CanvasRenderingContext2D,
  stroke: Pick<WhiteboardStroke, "kind" | "color" | "width" | "points">
) {
  const pts = stroke.points;
  if (pts.length < 2) return;

  c.save();
  c.strokeStyle = stroke.color;
  c.fillStyle = stroke.color;
  c.lineWidth = stroke.width;
  c.lineCap = "round";
  c.lineJoin = "round";

  if (stroke.kind === "pen") {
    if (pts.length === 2) {
      c.beginPath();
      c.arc(pts[0], pts[1], stroke.width / 2, 0, Math.PI * 2);
      c.fill();
      c.restore();
      return;
    }
    c.beginPath();
    c.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) {
      c.lineTo(pts[i], pts[i + 1]);
    }
    c.stroke();
  } else if (stroke.kind === "line") {
    if (pts.length >= 4) {
      c.beginPath();
      c.moveTo(pts[0], pts[1]);
      c.lineTo(pts[2], pts[3]);
      c.stroke();
    }
  } else if (stroke.kind === "rect") {
    if (pts.length >= 4) {
      const x = Math.min(pts[0], pts[2]);
      const y = Math.min(pts[1], pts[3]);
      const w = Math.abs(pts[2] - pts[0]);
      const h = Math.abs(pts[3] - pts[1]);
      c.strokeRect(x, y, w, h);
    }
  } else if (stroke.kind === "ellipse") {
    if (pts.length >= 4) {
      const cx = (pts[0] + pts[2]) / 2;
      const cy = (pts[1] + pts[3]) / 2;
      const rx = Math.abs(pts[2] - pts[0]) / 2;
      const ry = Math.abs(pts[3] - pts[1]) / 2;
      c.beginPath();
      c.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2);
      c.stroke();
    }
  }

  c.restore();
}

function drawGrid(
  c: CanvasRenderingContext2D,
  width: number,
  height: number
) {
  c.save();
  c.fillStyle = "rgba(139, 149, 171, 0.18)";
  const step = 28;
  for (let x = step; x < width; x += step) {
    for (let y = step; y < height; y += step) {
      c.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
    }
  }
  c.restore();
}

function WhiteboardView({
  ctx,
  handle,
  transport,
}: {
  ctx: AppContext<WhiteboardConfig>;
  handle: CrdtDocHandle<WhiteboardDoc>;
  transport?: TransportService;
}) {
  const initialTool: WhiteboardTool =
    ctx.config.defaultTool === "line" ||
    ctx.config.defaultTool === "rect" ||
    ctx.config.defaultTool === "ellipse"
      ? ctx.config.defaultTool
      : "pen";

  const [tool, setTool] = useState<WhiteboardTool>(initialTool);
  const [color, setColor] = useState<string>(
    ctx.config.defaultColor || SWATCH_COLORS[0]
  );
  const [strokeWidth, setStrokeWidth] = useState<number>(() => {
    const n = Number(ctx.config.defaultStrokeWidth);
    return Number.isFinite(n) && n >= 1 && n <= 24 ? Math.round(n) : 4;
  });
  const [strokes, setStrokes] = useState<WhiteboardStroke[]>(() =>
    getOrderedStrokes(handle.getDoc())
  );
  const [transportStatus, setTransportStatus] = useState<TransportStatus | null>(
    () => (transport ? transport.getStatus() : null)
  );
  const [, bumpIdentity] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageWrapRef = useRef<HTMLDivElement>(null);
  const draftStrokeRef = useRef<{
    kind: WhiteboardShapeKind;
    color: string;
    width: number;
    points: number[];
  } | null>(null);
  const pointerDownRef = useRef(false);
  const sizeRef = useRef<{ w: number; h: number }>({ w: 960, h: 600 });

  const showGrid = ctx.config.showGrid !== false;
  const writePolicy = resolveWhiteboardWritePolicy(ctx.config);
  const linkedWallet = ctx.identity.delegation?.wallet.toLowerCase();
  const isOwner =
    Boolean(linkedWallet) && linkedWallet === ctx.boot.owner.toLowerCase();
  const readOnly =
    (writePolicy === "wallet-required" && !linkedWallet) ||
    (writePolicy === "owner-only" && !isOwner);

  function repaintCanvas(currentStrokes: WhiteboardStroke[]) {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const c = canvas.getContext("2d");
    if (!c) return;

    const dpr =
      typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const { w, h } = sizeRef.current;

    c.save();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    if (showGrid) {
      drawGrid(c, w, h);
    }

    for (const s of currentStrokes) {
      drawStrokeOnContext(c, s);
    }

    if (draftStrokeRef.current) {
      drawStrokeOnContext(c, draftStrokeRef.current);
    }
    c.restore();
  }

  useEffect(() => {
    const unsubDoc = handle.subscribe((nextDoc) => {
      setStrokes(getOrderedStrokes(nextDoc));
    });
    const unsubTransport = transport
      ? transport.onStatusChange(setTransportStatus)
      : undefined;
    const unsubIdentity = ctx.identity.onChange(() =>
      bumpIdentity((n) => n + 1)
    );
    setStrokes(getOrderedStrokes(handle.getDoc()));
    return () => {
      unsubDoc();
      unsubTransport?.();
      unsubIdentity();
    };
  }, [handle, transport, ctx.identity]);

  useEffect(() => {
    const wrap = stageWrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    function updateCanvasBounds() {
      if (!wrap || !canvas) return;
      const rect = wrap.getBoundingClientRect();
      const w = Math.max(320, Math.floor(rect.width));
      const h = Math.max(240, Math.floor(rect.height));
      const dpr =
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      sizeRef.current = { w, h };
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      repaintCanvas(getOrderedStrokes(handle.getDoc()));
    }

    updateCanvasBounds();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => updateCanvasBounds())
        : null;
    ro?.observe(wrap);
    return () => ro?.disconnect();
  }, [handle, showGrid]);

  useEffect(() => {
    repaintCanvas(strokes);
  }, [strokes, showGrid]);

  function getRelativePoint(e: PointerEvent): { x: number; y: number } {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  function eraseAtPoint(x: number, y: number) {
    const current = getOrderedStrokes(handle.getDoc());
    for (let i = current.length - 1; i >= 0; i--) {
      if (hitTestStroke(current[i], x, y)) {
        eraseStrokeById(handle, current[i].id);
        break;
      }
    }
  }

  function handlePointerDown(e: PointerEvent) {
    if (readOnly || e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    pointerDownRef.current = true;
    const { x, y } = getRelativePoint(e);

    if (tool === "eraser") {
      eraseAtPoint(x, y);
      return;
    }

    draftStrokeRef.current = {
      kind: tool,
      color,
      width: strokeWidth,
      points: tool === "pen" ? [x, y] : [x, y, x, y],
    };
    repaintCanvas(strokes);
  }

  function handlePointerMove(e: PointerEvent) {
    if (!pointerDownRef.current || readOnly) return;
    const { x, y } = getRelativePoint(e);

    if (tool === "eraser") {
      eraseAtPoint(x, y);
      return;
    }

    const draft = draftStrokeRef.current;
    if (!draft) return;

    if (draft.kind === "pen") {
      draft.points.push(x, y);
    } else {
      draft.points[2] = x;
      draft.points[3] = y;
    }
    repaintCanvas(strokes);
  }

  function finishPointerGesture() {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;
    const draft = draftStrokeRef.current;
    draftStrokeRef.current = null;
    if (!draft) return;

    addStrokeToDoc(handle, {
      kind: draft.kind,
      color: draft.color,
      width: draft.width,
      points: draft.points,
      authorKey: ctx.identity.sessionPubKey,
      authorLabel: ctx.identity.getDisplayName(),
    });
  }

  function handleExportPng() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement("a");
    link.download = `${(ctx.boot.appTitle || "whiteboard")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  }

  const myAuthorKey = ctx.identity.sessionPubKey;
  const hasOwnStroke = strokes.some((s) => s.authorKey === myAuthorKey);
  const isGated = transportStatus?.state === "gated";
  const peerCount = transportStatus?.peerIds.length ?? 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        userSelect: "none",
      }}
    >
      {/* Collaborative Canvas Toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.65rem",
          padding: "0.55rem 1rem",
          borderBottom: "1px solid var(--border)",
          background: "var(--panel)",
          flexWrap: "wrap",
          fontSize: "0.78rem",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.45rem",
            flexWrap: "wrap",
          }}
        >
          {/* Drawing Tool Picker */}
          {(
            [
              ["pen", "Pen"],
              ["line", "Line"],
              ["rect", "Rect"],
              ["ellipse", "Ellipse"],
              ["eraser", "Eraser"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              class={`mth-btn ${tool === id ? "pri" : ""}`}
              disabled={readOnly}
              onClick={() => setTool(id)}
              style={{ padding: "0.28rem 0.55rem" }}
            >
              {label}
            </button>
          ))}

          <span
            style={{
              width: "1px",
              height: "1.2rem",
              background: "var(--border)",
              margin: "0 0.15rem",
            }}
          />

          {/* Color Swatches + Picker */}
          <div style={{ display: "flex", alignItems: "center", gap: "0.28rem" }}>
            {SWATCH_COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={`Color ${swatch}`}
                disabled={readOnly}
                onClick={() => {
                  setColor(swatch);
                  if (tool === "eraser") setTool("pen");
                }}
                style={{
                  cursor: "pointer",
                  width: "1.25rem",
                  height: "1.25rem",
                  borderRadius: "999px",
                  border:
                    color.toLowerCase() === swatch.toLowerCase()
                      ? "2px solid #fff"
                      : "1px solid var(--border)",
                  background: swatch,
                  padding: 0,
                }}
              />
            ))}
            <input
              type="color"
              value={color}
              disabled={readOnly}
              onInput={(e) => {
                setColor((e.target as HTMLInputElement).value);
                if (tool === "eraser") setTool("pen");
              }}
              title="Custom stroke color"
              style={{
                width: "1.45rem",
                height: "1.45rem",
                padding: 0,
                border: "none",
                background: "transparent",
                cursor: "pointer",
              }}
            />
          </div>

          <span
            style={{
              width: "1px",
              height: "1.2rem",
              background: "var(--border)",
              margin: "0 0.15rem",
            }}
          />

          {/* Stroke Width Controls */}
          <div style={{ display: "flex", alignItems: "center", gap: "0.25rem" }}>
            {WIDTH_PRESETS.map((w) => (
              <button
                key={w}
                type="button"
                class={`mth-btn ${strokeWidth === w ? "pri" : ""}`}
                disabled={readOnly}
                onClick={() => setStrokeWidth(w)}
                title={`${w}px stroke width`}
                style={{ padding: "0.24rem 0.45rem", fontSize: "0.72rem" }}
              >
                {w}px
              </button>
            ))}
          </div>
        </div>

        {/* Right Side: Undo / Clear / Export + Automerge Sync Status */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.4rem",
            flexWrap: "wrap",
          }}
        >
          <span class="mth-pill ok" title="Backed by Automerge WASM CRDT">
            CRDT · {strokes.length} {strokes.length === 1 ? "stroke" : "strokes"}
          </span>

          {transport && isGated && (
            <button
              type="button"
              class="mth-btn pri"
              onClick={() => transport.openGateModal()}
            >
              Join P2P Sync
            </button>
          )}
          {transport && !isGated && (
            <button
              type="button"
              class="mth-btn"
              disabled={peerCount === 0}
              onClick={() => void handle.syncNow()}
              title="Trigger binary Automerge CRDT sync with connected peers"
            >
              Sync ({peerCount})
            </button>
          )}

          <button
            type="button"
            class="mth-btn"
            disabled={readOnly || !hasOwnStroke}
            onClick={() => undoLastAuthorStroke(handle, myAuthorKey)}
            title="Undo your most recent stroke"
          >
            Undo
          </button>
          <button
            type="button"
            class="mth-btn"
            disabled={readOnly || strokes.length === 0}
            onClick={() => clearWhiteboardDoc(handle)}
            title="Clear shared canvas"
          >
            Clear
          </button>
          <button
            type="button"
            class="mth-btn"
            onClick={handleExportPng}
            title="Export canvas as PNG"
          >
            PNG
          </button>
        </div>
      </div>

      {readOnly && (
        <div
          style={{
            padding: "0.45rem 1rem",
            background: "rgba(91, 140, 255, 0.08)",
            borderBottom: "1px solid var(--border)",
            fontSize: "0.76rem",
            color: "#8fb2ff",
          }}
        >
          {writePolicy === "owner-only" ? (
            <>
              Owner-Only Board — Link the app owner <code>0x</code> wallet in
              the top bar to draw on this board.
            </>
          ) : (
            <>
              Read-Only Mode for Guests — Link a <code>0x</code> wallet in the
              top bar to draw on this board.
            </>
          )}
        </div>
      )}

      {/* Interactive HiDPI Canvas Stage */}
      <div
        ref={stageWrapRef}
        style={{
          flex: 1,
          minHeight: 0,
          position: "relative",
          overflow: "hidden",
          background: "var(--bg)",
          cursor: readOnly
            ? "default"
            : tool === "eraser"
            ? "cell"
            : "crosshair",
        }}
      >
        <canvas
          ref={canvasRef}
          onPointerDown={(e) => handlePointerDown(e as unknown as PointerEvent)}
          onPointerMove={(e) => handlePointerMove(e as unknown as PointerEvent)}
          onPointerUp={() => finishPointerGesture()}
          onPointerCancel={() => finishPointerGesture()}
          style={{
            display: "block",
            touchAction: "none",
          }}
        />
      </div>
    </div>
  );
}

let activeDocHandle: CrdtDocHandle<WhiteboardDoc> | null = null;
let activeWhiteboardKey = "";

const whiteboardModule: ModuleDefinition<WhiteboardConfig> = {
  id: "official/whiteboard",
  async setup(ctx) {
    const docId = resolveWhiteboardDocId(ctx.config);
    const writePolicy = resolveWhiteboardWritePolicy(ctx.config);
    const nextKey = `${docId}:${writePolicy}`;
    if (!activeDocHandle || activeWhiteboardKey !== nextKey) {
      const crdt = await ctx.services.waitFor<CrdtService>("crdt", 15_000);
      activeDocHandle = await crdt.openDocument<WhiteboardDoc>(docId, {
        genesisBytes: WHITEBOARD_GENESIS_BYTES,
        validator: isValidWhiteboardDoc,
        writePolicy,
      });
      activeWhiteboardKey = nextKey;
    }
  },
  slots: {
    tab: {
      label: "Whiteboard",
      mount(el, ctx) {
        if (!activeDocHandle) {
          el.innerHTML = `<div class="mth-err">Whiteboard requires an active CAP_CRDT provider (official/automerge).</div>`;
          return;
        }
        const transport = ctx.services.use<TransportService>("transport");
        render(
          <WhiteboardView
            ctx={ctx}
            handle={activeDocHandle}
            transport={transport}
          />,
          el
        );
        return () => render(null, el);
      },
    },
  },
};

export default whiteboardModule;

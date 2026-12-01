import type { CrdtDocHandle } from "./types.ts";

export type WhiteboardShapeKind = "pen" | "line" | "rect" | "ellipse";
export type WhiteboardTool = WhiteboardShapeKind | "eraser";

export interface WhiteboardConfig {
  defaultTool?: WhiteboardShapeKind;
  defaultColor?: string;
  defaultStrokeWidth?: number;
  showGrid?: boolean;
  readOnlyForGuests?: boolean;
}

export interface WhiteboardStroke {
  id: string;
  kind: WhiteboardShapeKind;
  color: string;
  width: number;
  points: number[];
  authorKey: string;
  authorLabel: string;
  createdAt: number;
}

export interface WhiteboardDoc extends Record<string, unknown> {
  strokes: Record<string, WhiteboardStroke>;
  clearedAt: number;
}

export function initWhiteboardDoc(draft: WhiteboardDoc): void {
  draft.strokes = {};
  draft.clearedAt = 0;
}

export function quantizeCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

export function simplifyPenPoints(points: number[], minDist = 2.0): number[] {
  if (points.length <= 4) {
    return points.map(quantizeCoord);
  }
  const minDistSq = minDist * minDist;
  const out: number[] = [quantizeCoord(points[0]), quantizeCoord(points[1])];
  let lastX = out[0];
  let lastY = out[1];

  const lastIdx = points.length - 2;
  for (let i = 2; i < lastIdx; i += 2) {
    const x = quantizeCoord(points[i]);
    const y = quantizeCoord(points[i + 1]);
    const dx = x - lastX;
    const dy = y - lastY;
    if (dx * dx + dy * dy >= minDistSq) {
      out.push(x, y);
      lastX = x;
      lastY = y;
    }
  }

  const endX = quantizeCoord(points[lastIdx]);
  const endY = quantizeCoord(points[lastIdx + 1]);
  if (endX !== lastX || endY !== lastY || out.length < 4) {
    out.push(endX, endY);
  }
  return out;
}

function randomStrokeId(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `${Date.now().toString(36)}-${hex}`;
}

export function isValidStroke(raw: unknown): raw is WhiteboardStroke {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Partial<WhiteboardStroke>;
  return (
    typeof s.id === "string" &&
    s.id.length > 0 &&
    (s.kind === "pen" ||
      s.kind === "line" ||
      s.kind === "rect" ||
      s.kind === "ellipse") &&
    typeof s.color === "string" &&
    typeof s.width === "number" &&
    Number.isFinite(s.width) &&
    Array.isArray(s.points) &&
    s.points.length >= 2 &&
    s.points.length % 2 === 0 &&
    typeof s.authorKey === "string" &&
    typeof s.authorLabel === "string" &&
    typeof s.createdAt === "number"
  );
}

export function getOrderedStrokes(doc: WhiteboardDoc): WhiteboardStroke[] {
  if (!doc || !doc.strokes || typeof doc.strokes !== "object") return [];
  const clearedAt = typeof doc.clearedAt === "number" ? doc.clearedAt : 0;
  const list: WhiteboardStroke[] = [];
  for (const val of Object.values(doc.strokes)) {
    if (isValidStroke(val) && val.createdAt >= clearedAt) {
      list.push(val);
    }
  }
  list.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
  return list;
}

export function addStrokeToDoc(
  handle: CrdtDocHandle<WhiteboardDoc>,
  input: {
    id?: string;
    kind: WhiteboardShapeKind;
    color: string;
    width: number;
    points: number[];
    authorKey: string;
    authorLabel: string;
    createdAt?: number;
  }
): WhiteboardStroke {
  const normalizedPoints =
    input.kind === "pen"
      ? simplifyPenPoints(input.points)
      : input.points.slice(0, 4).map(quantizeCoord);

  if (normalizedPoints.length < 2) {
    throw new Error("Stroke requires at least one coordinate pair");
  }

  const stroke: WhiteboardStroke = {
    id: input.id || randomStrokeId(),
    kind: input.kind,
    color: input.color,
    width: Math.min(32, Math.max(1, Math.round(input.width))),
    points: normalizedPoints,
    authorKey: input.authorKey,
    authorLabel: input.authorLabel,
    createdAt: input.createdAt ?? Date.now(),
  };

  handle.change((draft) => {
    if (!draft.strokes) {
      draft.strokes = {};
    }
    draft.strokes[stroke.id] = {
      id: stroke.id,
      kind: stroke.kind,
      color: stroke.color,
      width: stroke.width,
      points: [...stroke.points],
      authorKey: stroke.authorKey,
      authorLabel: stroke.authorLabel,
      createdAt: stroke.createdAt,
    };
  }, `stroke:${stroke.kind}`);

  return stroke;
}

export function undoLastAuthorStroke(
  handle: CrdtDocHandle<WhiteboardDoc>,
  authorKey: string
): string | null {
  const ordered = getOrderedStrokes(handle.getDoc());
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i].authorKey === authorKey) {
      const targetId = ordered[i].id;
      handle.change((draft) => {
        if (draft.strokes && targetId in draft.strokes) {
          delete draft.strokes[targetId];
        }
      }, "undo");
      return targetId;
    }
  }
  return null;
}

export function eraseStrokeById(
  handle: CrdtDocHandle<WhiteboardDoc>,
  strokeId: string
): boolean {
  const cur = handle.getDoc();
  if (!cur.strokes || !(strokeId in cur.strokes)) return false;
  handle.change((draft) => {
    if (draft.strokes && strokeId in draft.strokes) {
      delete draft.strokes[strokeId];
    }
  }, "erase");
  return true;
}

export function clearWhiteboardDoc(handle: CrdtDocHandle<WhiteboardDoc>): void {
  const now = Date.now();
  handle.change((draft) => {
    if (draft.strokes) {
      for (const k of Object.keys(draft.strokes)) {
        delete draft.strokes[k];
      }
    } else {
      draft.strokes = {};
    }
    draft.clearedAt = now;
  }, "clear");
}

function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function hitTestStroke(
  stroke: WhiteboardStroke,
  x: number,
  y: number,
  baseTolerance = 8
): boolean {
  const tol = baseTolerance + stroke.width * 0.6;
  const pts = stroke.points;
  if (pts.length < 2) return false;

  if (stroke.kind === "pen" || stroke.kind === "line") {
    if (pts.length === 2) {
      return Math.hypot(x - pts[0], y - pts[1]) <= tol;
    }
    for (let i = 0; i <= pts.length - 4; i += 2) {
      if (
        pointToSegmentDist(x, y, pts[i], pts[i + 1], pts[i + 2], pts[i + 3]) <=
        tol
      ) {
        return true;
      }
    }
    return false;
  }

  if (pts.length < 4) return false;
  const minX = Math.min(pts[0], pts[2]);
  const maxX = Math.max(pts[0], pts[2]);
  const minY = Math.min(pts[1], pts[3]);
  const maxY = Math.max(pts[1], pts[3]);

  if (stroke.kind === "rect") {
    const nearEdge =
      pointToSegmentDist(x, y, minX, minY, maxX, minY) <= tol ||
      pointToSegmentDist(x, y, maxX, minY, maxX, maxY) <= tol ||
      pointToSegmentDist(x, y, maxX, maxY, minX, maxY) <= tol ||
      pointToSegmentDist(x, y, minX, maxY, minX, minY) <= tol;
    return nearEdge;
  }

  // ellipse
  const rx = Math.max(1, (maxX - minX) / 2);
  const ry = Math.max(1, (maxY - minY) / 2);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const norm = Math.hypot((x - cx) / rx, (y - cy) / ry);
  const avgR = (rx + ry) / 2;
  return Math.abs(norm - 1) * avgR <= tol;
}

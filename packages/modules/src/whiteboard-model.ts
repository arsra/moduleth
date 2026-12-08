import * as Automerge from "@automerge/automerge/slim";
import type { CrdtDocHandle, CrdtWritePolicy } from "./types.ts";

export type WhiteboardShapeKind = "pen" | "line" | "rect" | "ellipse";
export type WhiteboardTool = WhiteboardShapeKind | "eraser";

export interface WhiteboardConfig {
  defaultTool?: WhiteboardShapeKind;
  defaultColor?: string;
  defaultStrokeWidth?: number;
  showGrid?: boolean;
  readOnlyForGuests?: boolean;
  writePolicy?: CrdtWritePolicy;
  epoch?: number;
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

export interface WhiteboardStoredStroke {
  id: Automerge.ImmutableString | string;
  kind: Automerge.ImmutableString | WhiteboardShapeKind;
  color: Automerge.ImmutableString | string;
  width: number;
  points: Uint8Array | number[];
  authorKey: Automerge.ImmutableString | string;
  authorLabel: Automerge.ImmutableString | string;
  createdAt: number;
}

export interface WhiteboardDoc extends Record<string, unknown> {
  schemaVersion: number;
  strokes: Record<string, WhiteboardStoredStroke>;
}

/**
 * Pre-serialized Automerge 3 initial document (`{ schemaVersion: 1, strokes: {} }`)
 * following the official Automerge Cookbook "Setting up an initial document structure" pattern.
 */
export const WHITEBOARD_GENESIS_BYTES = new Uint8Array([
  133, 111, 74, 131, 248, 157, 50, 171, 0, 151, 1, 1, 16, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 255, 241, 118, 121, 164, 208, 90, 42, 124, 88,
  131, 124, 9, 219, 14, 204, 54, 25, 20, 5, 190, 66, 150, 195, 235, 87, 109,
  111, 87, 77, 172, 244, 7, 1, 2, 3, 2, 19, 2, 35, 2, 53, 17, 64, 2, 86, 2, 8,
  21, 23, 33, 2, 35, 2, 52, 1, 66, 3, 86, 3, 87, 1, 128, 1, 2, 127, 0, 127, 1,
  127, 2, 127, 0, 127, 15, 105, 110, 105, 116, 32, 119, 104, 105, 116, 101, 98,
  111, 97, 114, 100, 127, 0, 127, 7, 126, 13, 115, 99, 104, 101, 109, 97, 86,
  101, 114, 115, 105, 111, 110, 7, 115, 116, 114, 111, 107, 101, 115, 2, 0, 2,
  1, 2, 126, 1, 0, 126, 20, 0, 1, 2, 0, 0,
]);

export function initWhiteboardDoc(draft: WhiteboardDoc): void {
  draft.schemaVersion = 1;
  draft.strokes = {};
}

export function resolveWhiteboardDocId(config?: WhiteboardConfig): string {
  const ep = Number(config?.epoch);
  return Number.isInteger(ep) && ep > 1 ? `whiteboard:v${ep}` : "whiteboard";
}

export function resolveWhiteboardWritePolicy(
  config?: WhiteboardConfig
): CrdtWritePolicy {
  if (
    config?.writePolicy === "owner-only" ||
    config?.writePolicy === "wallet-required" ||
    config?.writePolicy === "anyone"
  ) {
    return config.writePolicy;
  }
  if (config?.readOnlyForGuests) {
    return "wallet-required";
  }
  return "anyone";
}

export function isValidWhiteboardDoc(raw: unknown): raw is WhiteboardDoc {
  if (!raw || typeof raw !== "object") return false;
  const d = raw as Record<string, unknown>;
  return (
    Boolean(d.strokes) &&
    typeof d.strokes === "object" &&
    !Array.isArray(d.strokes)
  );
}

export function quantizeCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Packs quantized `(x, y)` stroke coordinates into a single little-endian IEEE-754 `Float32`
 * `Uint8Array` scalar so a 200-point pen curve produces 1 Automerge `bytes` op instead of 400 RGA `List` ops.
 */
export function encodeStrokePoints(points: readonly number[]): Uint8Array {
  const out = new Uint8Array(points.length * 4);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i < points.length; i++) {
    view.setFloat32(i * 4, quantizeCoord(points[i]), true);
  }
  return out;
}

export function decodeStrokePoints(raw: unknown): number[] | null {
  if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) {
    const bytes =
      raw instanceof Uint8Array
        ? raw
        : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (bytes.byteLength < 8 || bytes.byteLength % 8 !== 0) return null;
    const count = bytes.byteLength / 4;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pts = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const n = view.getFloat32(i * 4, true);
      if (!Number.isFinite(n)) return null;
      pts[i] = quantizeCoord(n);
    }
    return pts;
  }
  if (
    Array.isArray(raw) &&
    raw.length >= 2 &&
    raw.length % 2 === 0 &&
    raw.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return raw.map(quantizeCoord);
  }
  return null;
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

function readScalarStr(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (Automerge.isImmutableString(raw)) return raw.toString();
  return null;
}

export function parseStoredStroke(raw: unknown): WhiteboardStroke | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const id = readScalarStr(s.id);
  const kind = readScalarStr(s.kind);
  const color = readScalarStr(s.color);
  const authorKey = readScalarStr(s.authorKey);
  const authorLabel = readScalarStr(s.authorLabel);
  const width = s.width;
  const createdAt = s.createdAt;
  if (
    !id ||
    (kind !== "pen" &&
      kind !== "line" &&
      kind !== "rect" &&
      kind !== "ellipse") ||
    color === null ||
    authorKey === null ||
    authorLabel === null ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt)
  ) {
    return null;
  }
  const points = decodeStrokePoints(s.points);
  if (!points || points.length < 2) return null;
  return {
    id,
    kind,
    color,
    width,
    points,
    authorKey,
    authorLabel,
    createdAt,
  };
}

export function isValidStroke(raw: unknown): raw is WhiteboardStroke {
  return parseStoredStroke(raw) !== null;
}

export function getOrderedStrokes(doc: WhiteboardDoc): WhiteboardStroke[] {
  if (!doc || !doc.strokes || typeof doc.strokes !== "object") return [];
  const list: WhiteboardStroke[] = [];
  for (const val of Object.values(doc.strokes)) {
    const parsed = parseStoredStroke(val);
    if (parsed) {
      list.push(parsed);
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

  let resolvedCreatedAt = input.createdAt;
  if (resolvedCreatedAt === undefined) {
    let maxExisting = 0;
    const curStrokes = handle.getDoc()?.strokes;
    if (curStrokes && typeof curStrokes === "object") {
      for (const s of Object.values(curStrokes)) {
        if (s && typeof s.createdAt === "number" && Number.isFinite(s.createdAt)) {
          if (s.createdAt > maxExisting) maxExisting = s.createdAt;
        }
      }
    }
    resolvedCreatedAt = Math.max(Date.now(), maxExisting + 1);
  }

  const stroke: WhiteboardStroke = {
    id: input.id || randomStrokeId(),
    kind: input.kind,
    color: input.color,
    width: Math.min(32, Math.max(1, Math.round(input.width))),
    points: normalizedPoints,
    authorKey: input.authorKey,
    authorLabel: input.authorLabel,
    createdAt: resolvedCreatedAt,
  };

  const packedPoints = encodeStrokePoints(stroke.points);

  handle.change((draft) => {
    draft.strokes[stroke.id] = {
      id: new Automerge.ImmutableString(stroke.id),
      kind: new Automerge.ImmutableString(stroke.kind),
      color: new Automerge.ImmutableString(stroke.color),
      width: stroke.width,
      points: packedPoints,
      authorKey: new Automerge.ImmutableString(stroke.authorKey),
      authorLabel: new Automerge.ImmutableString(stroke.authorLabel),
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

/**
 * Clears all strokes causally observed in `draft.strokes` via Automerge Map key deletion,
 * without setting a wall-clock `clearedAt` watermark that could hide post-clear strokes from clock-skewed peers.
 */
export function clearWhiteboardDoc(handle: CrdtDocHandle<WhiteboardDoc>): void {
  handle.change((draft) => {
    if (draft.strokes) {
      for (const k of Object.keys(draft.strokes)) {
        delete draft.strokes[k];
      }
    }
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const BOARD_SELECTORS = {
  boards: "0x49a852e5",
  postCount: "0x8614b0b8",
  getPosts: "0xf0d1c7c0",
  createPost: "0xc55abff7",
  owner: "0x8da5cb5b",
} as const;

export type BoardPostingPolicy = "owner-only" | "anyone";

export interface BoardStateInfo {
  installed: boolean;
  policy: BoardPostingPolicy;
}

export interface BoardPostItem {
  id: number;
  author: string;
  createdAt: number;
  pinned: boolean;
  content: string;
}

export interface BoardConfig {
  postingPolicy?: BoardPostingPolicy;
  pageSize?: number;
  boardDescription?: string;
}

function strip0x(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

function padUintWord(val: number | bigint): string {
  return BigInt(val).toString(16).padStart(64, "0");
}

function padAddressWord(address: string): string {
  const clean = strip0x(address).toLowerCase();
  if (clean.length !== 40) {
    throw new Error(`Invalid Ethereum address: ${address}`);
  }
  return clean.padStart(64, "0");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = strip0x(hex);
  if (clean.length % 2 !== 0) {
    throw new Error("Invalid odd-length hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const b = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(b)) throw new Error("Invalid hex byte");
    out[i] = b;
  }
  return out;
}

function bytesToHexNoPrefix(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function encodeDynamicString(str: string): string {
  const raw = encoder.encode(str);
  const hex = bytesToHexNoPrefix(raw);
  const paddedLen = Math.ceil(hex.length / 64) * 64;
  return padUintWord(raw.length) + hex.padEnd(paddedLen, "0");
}

function readUint(bytes: Uint8Array, byteOffset: number): number {
  const slice = bytes.subarray(byteOffset, byteOffset + 32);
  let val = 0n;
  for (let i = 0; i < slice.length; i++) {
    val = (val << 8n) | BigInt(slice[i]);
  }
  return Number(val);
}

function readAddressHex(bytes: Uint8Array, byteOffset: number): string {
  return `0x${bytesToHexNoPrefix(
    bytes.subarray(byteOffset + 12, byteOffset + 32)
  )}`;
}

function readDynamicStringAt(bytes: Uint8Array, byteOffset: number): string {
  const len = readUint(bytes, byteOffset);
  const start = byteOffset + 32;
  return decoder.decode(bytes.subarray(start, start + len));
}

export function encodeBoardPolicyExtensionData(
  policy: BoardPostingPolicy
): string {
  return `0x${padUintWord(policy === "anyone" ? 1 : 0)}`;
}

export function encodeBoards(appAddress: string): string {
  return `${BOARD_SELECTORS.boards}${padAddressWord(appAddress)}`;
}

export function encodePostCount(appAddress: string): string {
  return `${BOARD_SELECTORS.postCount}${padAddressWord(appAddress)}`;
}

export function encodeGetPosts(
  appAddress: string,
  offset: number,
  limit: number
): string {
  return (
    BOARD_SELECTORS.getPosts +
    padAddressWord(appAddress) +
    padUintWord(offset) +
    padUintWord(limit)
  );
}

export function encodeCreatePost(
  appAddress: string,
  content: string,
  pinned: boolean
): string {
  const strTail = encodeDynamicString(content);
  return (
    BOARD_SELECTORS.createPost +
    padAddressWord(appAddress) +
    padUintWord(96) +
    padUintWord(pinned ? 1 : 0) +
    strTail
  );
}

export function encodeAppOwner(): string {
  return BOARD_SELECTORS.owner;
}

export function decodeBoardsResult(returnHex: string): BoardStateInfo {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 64) {
    return { installed: false, policy: "owner-only" };
  }
  const installed = readUint(bytes, 0) !== 0;
  const policyNum = readUint(bytes, 32);
  return {
    installed,
    policy: policyNum === 1 ? "anyone" : "owner-only",
  };
}

export function decodePostCountResult(returnHex: string): number {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 32) return 0;
  return readUint(bytes, 0);
}

export function decodeAddressResult(returnHex: string): string {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 32) {
    return "0x0000000000000000000000000000000000000000";
  }
  return readAddressHex(bytes, 0);
}

export function decodeGetPostsResult(returnHex: string): BoardPostItem[] {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 64) return [];
  const arrOffset = readUint(bytes, 0);
  const count = readUint(bytes, arrOffset);
  const elemsBase = arrOffset + 32;
  const out: BoardPostItem[] = [];

  for (let i = 0; i < count; i++) {
    const relTupleOffset = readUint(bytes, elemsBase + i * 32);
    const t = elemsBase + relTupleOffset;
    const id = readUint(bytes, t);
    const author = readAddressHex(bytes, t + 32);
    const createdAt = readUint(bytes, t + 64);
    const pinned = readUint(bytes, t + 96) !== 0;
    const contentRelOffset = readUint(bytes, t + 128);
    const content = readDynamicStringAt(bytes, t + contentRelOffset);

    out.push({
      id,
      author,
      createdAt,
      pinned,
      content,
    });
  }

  return out;
}

export function sortBoardPosts(posts: BoardPostItem[]): BoardPostItem[] {
  return [...posts].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.id - a.id;
  });
}

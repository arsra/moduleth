const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SELECTORS = {
  setTitle: "0x72910be0",
  setModuleConfig: "0x8a7b2b16",
  setModules: "0x684ed7e2",
  freeze: "0x62a5af3b",
  renounceAndFreeze: "0x659458c5",
  getModuleSummaries: "0xa9cef722",
  getModuleVersion: "0xa91c8d4f",
  validateComposition: "0xefc8dcb3",
  readModuleManifest: "0x4a44e3cd",
  moduleConfigs: "0x4e42c5ff",
} as const;

/** Mirrors `ModulethApp.MAX_TITLE_LENGTH`: app titles are capped at 128 UTF-8 bytes on-chain. */
export const MAX_TITLE_BYTES = 128;

export function titleByteLength(title: string): number {
  return encoder.encode(title).length;
}

export interface ModuleRefInput {
  moduleId: string;
  version: number;
}

export interface ModuleConfigWriteInput {
  moduleId: string;
  configJson: string;
  extensionData?: string;
}

export interface RegistryModuleSummary {
  moduleId: string;
  namespace: string;
  slug: string;
  label: string;
  latestKind: "kernel" | "service" | "tab";
  latestVersion: number;
  official: boolean;
}

export interface RegistryModuleDetail {
  moduleId: string;
  version: number;
  namespace: string;
  slug: string;
  kind: "kernel" | "service" | "tab";
  label: string;
  entrySpecifier: string;
  manifestPointers: string[];
  provides: string[];
  requires: string[];
  extension: string;
  official: boolean;
}

function strip0x(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

function padUintWord(val: number | bigint): string {
  return BigInt(val).toString(16).padStart(64, "0");
}

function padBytes32Word(hex32: string): string {
  const clean = strip0x(hex32).toLowerCase();
  if (clean.length > 64) {
    throw new Error(`Invalid bytes32 hex length: ${hex32}`);
  }
  return clean.padEnd(64, "0");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = strip0x(hex);
  if (clean.length % 2 !== 0) {
    throw new Error("Invalid odd-length hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error("Invalid hex byte");
    out[i] = byte;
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

function encodeDynamicBytes(raw: Uint8Array): string {
  const hex = bytesToHexNoPrefix(raw);
  const paddedLen = Math.ceil(hex.length / 64) * 64;
  return padUintWord(raw.length) + hex.padEnd(paddedLen, "0");
}

function encodeDynamicString(str: string): string {
  return encodeDynamicBytes(encoder.encode(str));
}

function encodeModuleRefArrayNoPrefix(mods: ModuleRefInput[]): string {
  let out = padUintWord(mods.length);
  for (const m of mods) {
    out += padBytes32Word(m.moduleId) + padUintWord(m.version);
  }
  return out;
}

function encodeModuleConfigTupleNoPrefix(cfg: ModuleConfigWriteInput): string {
  const strTail = encodeDynamicString(cfg.configJson);
  const extBytes = cfg.extensionData ? hexToBytes(cfg.extensionData) : new Uint8Array(0);
  const extTail = encodeDynamicBytes(extBytes);

  const strOffset = 3 * 32; // 96 bytes head (bytes32, offsetString, offsetBytes)
  const extOffset = strOffset + strTail.length / 2;

  return (
    padBytes32Word(cfg.moduleId) +
    padUintWord(strOffset) +
    padUintWord(extOffset) +
    strTail +
    extTail
  );
}

function encodeModuleConfigArrayNoPrefix(
  configs: ModuleConfigWriteInput[]
): string {
  const encodedTuples = configs.map(encodeModuleConfigTupleNoPrefix);
  let out = padUintWord(configs.length);
  let runningOffset = configs.length * 32;
  for (const tup of encodedTuples) {
    out += padUintWord(runningOffset);
    runningOffset += tup.length / 2;
  }
  for (const tup of encodedTuples) {
    out += tup;
  }
  return out;
}

export function encodeSetTitle(newTitle: string): string {
  return `${SELECTORS.setTitle}${padUintWord(32)}${encodeDynamicString(newTitle)}`;
}

export function encodeSetModuleConfig(
  moduleId: string,
  configJson: string,
  extensionDataHex = "0x"
): string {
  const strTail = encodeDynamicString(configJson);
  const extTail = encodeDynamicBytes(hexToBytes(extensionDataHex));
  const strOffset = 3 * 32;
  const extOffset = strOffset + strTail.length / 2;
  return (
    SELECTORS.setModuleConfig +
    padBytes32Word(moduleId) +
    padUintWord(strOffset) +
    padUintWord(extOffset) +
    strTail +
    extTail
  );
}

export function encodeSetModules(
  nextModules: ModuleRefInput[],
  configs: ModuleConfigWriteInput[]
): string {
  const modsEncoded = encodeModuleRefArrayNoPrefix(nextModules);
  const cfgsEncoded = encodeModuleConfigArrayNoPrefix(configs);
  const modsOffset = 2 * 32; // 64
  const cfgsOffset = modsOffset + modsEncoded.length / 2;
  return (
    SELECTORS.setModules +
    padUintWord(modsOffset) +
    padUintWord(cfgsOffset) +
    modsEncoded +
    cfgsEncoded
  );
}

export function encodeFreeze(): string {
  return SELECTORS.freeze;
}

export function encodeRenounceAndFreeze(): string {
  return SELECTORS.renounceAndFreeze;
}

export function encodeGetModuleSummaries(offset: number, limit: number): string {
  return (
    SELECTORS.getModuleSummaries + padUintWord(offset) + padUintWord(limit)
  );
}

export function encodeGetModuleVersion(
  moduleId: string,
  version: number
): string {
  return (
    SELECTORS.getModuleVersion +
    padBytes32Word(moduleId) +
    padUintWord(version)
  );
}

export function encodeValidateComposition(modules: ModuleRefInput[]): string {
  return (
    SELECTORS.validateComposition +
    padUintWord(32) +
    encodeModuleRefArrayNoPrefix(modules)
  );
}

export function encodeReadModuleManifest(
  moduleId: string,
  version: number
): string {
  return (
    SELECTORS.readModuleManifest +
    padBytes32Word(moduleId) +
    padUintWord(version)
  );
}

export function encodeModuleConfigs(moduleId: string): string {
  return `${SELECTORS.moduleConfigs}${padBytes32Word(moduleId)}`;
}

/**
 * Automatically derives ABI `extensionData` for known official stateful extensions
 * (such as `official/board` -> `BoardExtension.PostingPolicy`) when raw hex is omitted.
 */
export function deriveExtensionCalldata(
  moduleName: string,
  configJson: string,
  explicitHex?: string
): string {
  const trimmedHex = (explicitHex || "").trim();
  if (trimmedHex && trimmedHex !== "0x" && trimmedHex !== "0X") {
    return trimmedHex;
  }
  if (moduleName === "official/board") {
    try {
      const parsed = JSON.parse(configJson || "{}") as {
        postingPolicy?: string;
      };
      const policyVal = parsed?.postingPolicy === "anyone" ? 1 : 0;
      return `0x${padUintWord(policyVal)}`;
    } catch {
      return `0x${padUintWord(0)}`;
    }
  }
  return "0x";
}

/*//////////////////////////////////////////////////////////////
                           ABI DECODERS
//////////////////////////////////////////////////////////////*/

function readUint(bytes: Uint8Array, byteOffset: number): number {
  const slice = bytes.subarray(byteOffset, byteOffset + 32);
  let val = 0n;
  for (let i = 0; i < slice.length; i++) {
    val = (val << 8n) | BigInt(slice[i]);
  }
  return Number(val);
}

function readBytes32Hex(bytes: Uint8Array, byteOffset: number): string {
  return `0x${bytesToHexNoPrefix(bytes.subarray(byteOffset, byteOffset + 32))}`;
}

function readAddressHex(bytes: Uint8Array, byteOffset: number): string {
  return `0x${bytesToHexNoPrefix(bytes.subarray(byteOffset + 12, byteOffset + 32))}`;
}

function readDynamicStringAt(bytes: Uint8Array, byteOffset: number): string {
  const len = readUint(bytes, byteOffset);
  const start = byteOffset + 32;
  return decoder.decode(bytes.subarray(start, start + len));
}

function readBytes32ArrayAt(bytes: Uint8Array, byteOffset: number): string[] {
  const len = readUint(bytes, byteOffset);
  const out: string[] = [];
  let cursor = byteOffset + 32;
  for (let i = 0; i < len; i++) {
    out.push(readBytes32Hex(bytes, cursor));
    cursor += 32;
  }
  return out;
}

function readAddressArrayAt(bytes: Uint8Array, byteOffset: number): string[] {
  const len = readUint(bytes, byteOffset);
  const out: string[] = [];
  let cursor = byteOffset + 32;
  for (let i = 0; i < len; i++) {
    out.push(readAddressHex(bytes, cursor));
    cursor += 32;
  }
  return out;
}

function kindFromUint8(k: number): "kernel" | "service" | "tab" {
  if (k === 0) return "kernel";
  if (k === 1) return "service";
  return "tab";
}

export function decodeStringResult(returnHex: string): string {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 64) return "";
  const strOffset = readUint(bytes, 0);
  return readDynamicStringAt(bytes, strOffset);
}

export function decodeModuleSummariesResult(
  returnHex: string
): RegistryModuleSummary[] {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 64) return [];
  const arrOffset = readUint(bytes, 0);
  const count = readUint(bytes, arrOffset);
  const elemsBase = arrOffset + 32;
  const out: RegistryModuleSummary[] = [];

  for (let i = 0; i < count; i++) {
    const relTupleOffset = readUint(bytes, elemsBase + i * 32);
    const t = elemsBase + relTupleOffset;
    const moduleId = readBytes32Hex(bytes, t);
    const nsOff = readUint(bytes, t + 32);
    const slugOff = readUint(bytes, t + 64);
    const labelOff = readUint(bytes, t + 96);
    const latestKind = kindFromUint8(readUint(bytes, t + 128));
    const latestVersion = readUint(bytes, t + 160);
    const official = readUint(bytes, t + 192) !== 0;

    out.push({
      moduleId,
      namespace: readDynamicStringAt(bytes, t + nsOff),
      slug: readDynamicStringAt(bytes, t + slugOff),
      label: readDynamicStringAt(bytes, t + labelOff),
      latestKind,
      latestVersion,
      official,
    });
  }

  return out;
}

export function decodeModuleVersionMetadata(
  returnHex: string
): RegistryModuleDetail {
  const bytes = hexToBytes(returnHex);
  if (bytes.length < 64) {
    throw new Error("Empty getModuleVersion response");
  }
  const t = readUint(bytes, 0);
  const moduleId = readBytes32Hex(bytes, t);
  const version = readUint(bytes, t + 32);
  const nsOff = readUint(bytes, t + 64);
  const slugOff = readUint(bytes, t + 96);
  const kind = kindFromUint8(readUint(bytes, t + 128));
  const labelOff = readUint(bytes, t + 160);
  const entryOff = readUint(bytes, t + 192);
  const manifestOff = readUint(bytes, t + 224);
  const providesOff = readUint(bytes, t + 256);
  const requiresOff = readUint(bytes, t + 288);
  const extension = readAddressHex(bytes, t + 320);
  const official = readUint(bytes, t + 352) !== 0;

  return {
    moduleId,
    version,
    namespace: readDynamicStringAt(bytes, t + nsOff),
    slug: readDynamicStringAt(bytes, t + slugOff),
    kind,
    label: readDynamicStringAt(bytes, t + labelOff),
    entrySpecifier: readDynamicStringAt(bytes, t + entryOff),
    manifestPointers: readAddressArrayAt(bytes, t + manifestOff),
    provides: readBytes32ArrayAt(bytes, t + providesOff),
    requires: readBytes32ArrayAt(bytes, t + requiresOff),
    extension,
    official,
  };
}

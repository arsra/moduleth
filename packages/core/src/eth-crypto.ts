import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

const encoder = new TextEncoder();

export interface SessionDelegationMessage {
  app: string;
  appChainId: number;
  wallet: string;
  sessionPubKey: string;
  issuedAt: number;
  expiresAt: number;
}

/**
 * Uses a chain-agnostic EIP712Domain (omitting domain.chainId so wallets on Mainnet/Base
 * don't reject off-chain signing on L2/Anvil) while still binding `appChainId` inside the
 * signed `SessionDelegation` struct to prevent cross-chain replay.
 */
export function buildDelegationTypedData(msg: SessionDelegationMessage) {
  return {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "verifyingContract", type: "address" },
      ],
      SessionDelegation: [
        { name: "app", type: "address" },
        { name: "appChainId", type: "uint256" },
        { name: "wallet", type: "address" },
        { name: "sessionPubKey", type: "string" },
        { name: "issuedAt", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
      ],
    },
    primaryType: "SessionDelegation" as const,
    domain: {
      name: "ModulethSession",
      version: "1",
      verifyingContract: msg.app as `0x${string}`,
    },
    message: {
      app: msg.app as `0x${string}`,
      appChainId: BigInt(msg.appChainId),
      wallet: msg.wallet as `0x${string}`,
      sessionPubKey: msg.sessionPubKey,
      issuedAt: BigInt(msg.issuedAt),
      expiresAt: BigInt(msg.expiresAt),
    },
  };
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function encodeUint256(val: bigint | number): Uint8Array {
  let n = BigInt(val);
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function encodeAddress(addr: string): Uint8Array {
  const raw = hexToBytes(addr);
  if (raw.length !== 20) throw new Error(`Invalid address: ${addr}`);
  const out = new Uint8Array(32);
  out.set(raw, 12);
  return out;
}

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

const DOMAIN_TYPEHASH = keccak_256(
  encoder.encode(
    "EIP712Domain(string name,string version,address verifyingContract)"
  )
);
const NAME_HASH = keccak_256(encoder.encode("ModulethSession"));
const VERSION_HASH = keccak_256(encoder.encode("1"));
const DELEGATION_TYPEHASH = keccak_256(
  encoder.encode(
    "SessionDelegation(address app,uint256 appChainId,address wallet,string sessionPubKey,uint64 issuedAt,uint64 expiresAt)"
  )
);

export function hashSessionDelegation(msg: SessionDelegationMessage): Uint8Array {
  const domainSeparator = keccak_256(
    concat(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, encodeAddress(msg.app))
  );

  const structHash = keccak_256(
    concat(
      DELEGATION_TYPEHASH,
      encodeAddress(msg.app),
      encodeUint256(msg.appChainId),
      encodeAddress(msg.wallet),
      keccak_256(encoder.encode(msg.sessionPubKey)),
      encodeUint256(msg.issuedAt),
      encodeUint256(msg.expiresAt)
    )
  );

  return keccak_256(
    concat(new Uint8Array([0x19, 0x01]), domainSeparator, structHash)
  );
}

/**
 * Recovers the Ethereum 0x signer address from an EIP-712 SessionDelegation signature purely in JS (0 RPC calls).
 */
export function recoverSessionDelegationSigner(
  msg: SessionDelegationMessage,
  signatureHex: string
): string {
  const digest = hashSessionDelegation(msg);
  const sigBytes = hexToBytes(signatureHex);
  if (sigBytes.length !== 65) {
    throw new Error("Invalid 65-byte secp256k1 signature");
  }
  const rAndS = sigBytes.subarray(0, 64);
  let v = sigBytes[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw new Error(`Invalid recovery id: ${v}`);

  const sig = secp256k1.Signature.fromCompact(rAndS).addRecoveryBit(v);
  const pubKeyUncompressed = sig.recoverPublicKey(digest).toRawBytes(false);
  const addrBytes = keccak_256(pubKeyUncompressed.subarray(1)).subarray(12);
  return bytesToHex(addrBytes).toLowerCase();
}

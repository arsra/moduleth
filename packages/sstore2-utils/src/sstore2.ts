import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  bytesToHex,
  concatBytes,
  concatHex,
  getContractAddress,
  keccak256,
  stringToHex,
} from "viem";
import { gzipSync } from "node:zlib";

export const SAFE_SINGLETON_FACTORY: Address =
  "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7";

export const SAFE_SINGLETON_FACTORY_BYTECODE: Hex =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

export const CHUNK_SALT: Hex = stringToHex("Moduleth", { size: 32 });

/** Maximum SSTORE2 payload per contract (24,576 byte EIP-170 cap minus 1-byte STOP prefix) */
export const MAX_SSTORE2_CHUNK_SIZE = 24_575;

/**
 * Wraps raw chunk bytes into Solady SSTORE2 creation initcode:
 * PUSH2 (len+1) DUP1 PUSH1 0x0a RETURNDATASIZE CODECOPY RETURNDATASIZE RETURN STOP <content>
 */
export function contentToInitCode(content: Uint8Array): Hex {
  if (content.length === 0 || content.length > MAX_SSTORE2_CHUNK_SIZE) {
    throw new Error(`Invalid SSTORE2 chunk length: ${content.length}`);
  }
  const runtimeLen = content.length + 1; // +1 for leading 0x00 STOP opcode
  const header = new Uint8Array([
    0x61,
    (runtimeLen >> 8) & 0xff,
    runtimeLen & 0xff,
    0x80,
    0x60,
    0x0a,
    0x3d,
    0x39,
    0x3d,
    0xf3,
    0x00,
  ]);
  return bytesToHex(concatBytes([header, content]));
}

export function predictChunkPointer(
  content: Uint8Array,
  deployer: Address = SAFE_SINGLETON_FACTORY,
  salt: Hex = CHUNK_SALT
): Address {
  const initCode = contentToInitCode(content);
  return getContractAddress({
    bytecode: initCode,
    from: deployer,
    opcode: "CREATE2",
    salt,
  });
}

export function splitIntoSSTORE2Chunks(
  data: Uint8Array,
  chunkSize: number = MAX_SSTORE2_CHUNK_SIZE
): Uint8Array[] {
  if (data.length === 0) {
    throw new Error("Cannot split empty payload into SSTORE2 chunks");
  }
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    chunks.push(data.subarray(offset, Math.min(offset + chunkSize, data.length)));
  }
  return chunks;
}

export function gzipBuffer(input: Uint8Array | string): Uint8Array {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return new Uint8Array(gzipSync(buf, { level: 9 }));
}

export function computeModuleId(namespace: string, slug: string): Hex {
  return keccak256(stringToHex(`${namespace}/${slug}`));
}

export function computeCapabilityId(capability: string): Hex {
  return keccak256(stringToHex(capability));
}

export interface ChunkProgressEvent {
  chunkIndex: number;
  totalChunks: number;
  pointer: Address;
  alreadyDeployed: boolean;
  txHash?: Hex;
}

export interface UploadChunksParams {
  publicClient: PublicClient<Transport, Chain | undefined>;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  data: Uint8Array;
  deployer?: Address;
  salt?: Hex;
  label?: string;
  onChunkProgress?: (event: ChunkProgressEvent) => void;
}

export async function uploadChunksToSSTORE2({
  publicClient,
  walletClient,
  data,
  deployer = SAFE_SINGLETON_FACTORY,
  salt = CHUNK_SALT,
  label = "asset",
  onChunkProgress,
}: UploadChunksParams): Promise<{
  pointers: Address[];
  deployedChunks: number;
  reusedChunks: number;
  byteLength: number;
}> {
  const chunks = splitIntoSSTORE2Chunks(data);
  const pointers = chunks.map((chunk) => predictChunkPointer(chunk, deployer, salt));

  let deployedChunks = 0;
  let reusedChunks = 0;

  for (let i = 0; i < chunks.length; i++) {
    const pointer = pointers[i];
    const expectedHexChars = 2 + (chunks[i].length + 1) * 2;
    const existingCode = await publicClient.getCode({ address: pointer });

    if (existingCode && existingCode !== "0x") {
      if (!existingCode.startsWith("0x00") || existingCode.length !== expectedHexChars) {
        throw new Error(
          `Unexpected bytecode at predicted SSTORE2 chunk ${pointer} for ${label}`
        );
      }
      reusedChunks++;
      onChunkProgress?.({
        chunkIndex: i,
        totalChunks: chunks.length,
        pointer,
        alreadyDeployed: true,
      });
      continue;
    }

    const initCode = contentToInitCode(chunks[i]);
    const hash = await walletClient.sendTransaction({
      to: deployer,
      data: concatHex([salt, initCode]),
      chain: walletClient.chain,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`Chunk ${i + 1}/${chunks.length} SSTORE2 deploy reverted for ${label}`);
    }

    const verifiedCode = await waitForDeployedChunkCode(
      publicClient,
      pointer,
      expectedHexChars,
      receipt.blockNumber
    );
    if (!verifiedCode) {
      throw new Error(
        `Chunk ${i + 1}/${chunks.length} bytecode missing after CREATE2 deploy (${pointer}) for ${label}`
      );
    }

    deployedChunks++;
    onChunkProgress?.({
      chunkIndex: i,
      totalChunks: chunks.length,
      pointer,
      alreadyDeployed: false,
      txHash: hash,
    });
  }

  return {
    pointers,
    deployedChunks,
    reusedChunks,
    byteLength: data.length,
  };
}

async function waitForDeployedChunkCode(
  publicClient: PublicClient<Transport, Chain | undefined>,
  pointer: Address,
  expectedHexChars: number,
  blockNumber: bigint,
  maxAttempts = 6,
  retryDelayMs = 500
): Promise<Hex | null> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let code: Hex | undefined;
    try {
      code = await publicClient.getCode({
        address: pointer,
        blockNumber,
      });
    } catch {
      try {
        code = await publicClient.getCode({ address: pointer });
      } catch {
        code = undefined;
      }
    }
    if (code && code.startsWith("0x00") && code.length === expectedHexChars) {
      return code;
    }
    if (attempt + 1 < maxAttempts) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  return null;
}

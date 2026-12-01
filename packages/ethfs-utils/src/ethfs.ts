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
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  parseAbiParameters,
  stringToHex,
} from "viem";
import { gzipSync } from "node:zlib";

export const CANONICAL_FILESTORE_ADDRESS: Address =
  "0xFe1411d6864592549AdE050215482e4385dFa0FB";

export const SAFE_SINGLETON_FACTORY: Address =
  "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7";

export const SAFE_SINGLETON_FACTORY_BYTECODE: Hex =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

export const ETHFS_SALT: Hex = stringToHex("EthFS", { size: 32 });
export const FILESTORE_DEPLOY_SALT: Hex = stringToHex("", { size: 32 });

/** Maximum SSTORE2 payload per contract (24,576 byte EIP-170 cap minus 1-byte STOP prefix) */
export const MAX_SSTORE2_CHUNK_SIZE = 24_575;

/**
 * Wraps raw chunk bytes into Solady/EthFS SSTORE2 creation initcode:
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
  deployer: Address = SAFE_SINGLETON_FACTORY
): Address {
  const initCode = contentToInitCode(content);
  return getContractAddress({
    bytecode: initCode,
    from: deployer,
    opcode: "CREATE2",
    salt: ETHFS_SALT,
  });
}

export function splitIntoEthFSChunks(
  data: Uint8Array,
  chunkSize: number = MAX_SSTORE2_CHUNK_SIZE
): Uint8Array[] {
  if (data.length === 0) {
    throw new Error("Cannot upload empty file to EthFS");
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

export const fileStoreAbi = [
  {
    type: "function",
    name: "deployer",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "fileExists",
    stateMutability: "view",
    inputs: [{ name: "filename", type: "string" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "readFile",
    stateMutability: "view",
    inputs: [{ name: "filename", type: "string" }],
    outputs: [{ name: "contents", type: "string" }],
  },
  {
    type: "function",
    name: "createFileFromPointers",
    stateMutability: "nonpayable",
    inputs: [
      { name: "filename", type: "string" },
      { name: "pointers", type: "address[]" },
      { name: "metadata", type: "bytes" },
    ],
    outputs: [
      { name: "pointer", type: "address" },
      {
        name: "file",
        type: "tuple",
        components: [
          { name: "size", type: "uint256" },
          {
            name: "slices",
            type: "tuple[]",
            components: [
              { name: "pointer", type: "address" },
              { name: "start", type: "uint32" },
              { name: "end", type: "uint32" },
            ],
          },
        ],
      },
    ],
  },
] as const;

export interface UploadEthFSParams {
  publicClient: PublicClient<Transport, Chain | undefined>;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  fileStoreAddress?: Address;
  filename: string;
  data: Uint8Array;
  contentType: string;
  contentEncoding?: string;
}

export async function uploadFileToEthFS({
  publicClient,
  walletClient,
  fileStoreAddress = CANONICAL_FILESTORE_ADDRESS,
  filename,
  data,
  contentType,
  contentEncoding,
}: UploadEthFSParams): Promise<{
  alreadyExisted: boolean;
  pointers: Address[];
  byteLength: number;
}> {
  const exists = await publicClient.readContract({
    address: fileStoreAddress,
    abi: fileStoreAbi,
    functionName: "fileExists",
    args: [filename],
  });

  const deployer = await publicClient.readContract({
    address: fileStoreAddress,
    abi: fileStoreAbi,
    functionName: "deployer",
  });

  const chunks = splitIntoEthFSChunks(data);
  const pointers = chunks.map((chunk) => predictChunkPointer(chunk, deployer));

  if (exists) {
    return { alreadyExisted: true, pointers, byteLength: data.length };
  }

  for (let i = 0; i < chunks.length; i++) {
    const pointer = pointers[i];
    const existingCode = await publicClient.getCode({ address: pointer });
    if (!existingCode || existingCode === "0x") {
      const initCode = contentToInitCode(chunks[i]);
      const hash = await walletClient.sendTransaction({
        to: deployer,
        data: concatHex([ETHFS_SALT, initCode]),
        chain: walletClient.chain,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") {
        throw new Error(`Chunk ${i} SSTORE2 deploy failed for ${filename}`);
      }
    }
  }

  const metadataJson = JSON.stringify({
    type: contentType,
    ...(contentEncoding ? { encoding: contentEncoding } : {}),
  });
  const metadata = encodeAbiParameters(parseAbiParameters("string"), [metadataJson]);

  const txHash = await walletClient.writeContract({
    address: fileStoreAddress,
    abi: fileStoreAbi,
    functionName: "createFileFromPointers",
    args: [filename, pointers, metadata],
    chain: walletClient.chain,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`createFileFromPointers reverted for ${filename}`);
  }

  return { alreadyExisted: false, pointers, byteLength: data.length };
}

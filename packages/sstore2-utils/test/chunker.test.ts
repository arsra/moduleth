import assert from "node:assert/strict";
import { bytesToHex, concatBytes } from "viem";
import {
  MAX_SSTORE2_CHUNK_SIZE,
  computeCapabilityId,
  computeModuleId,
  contentToInitCode,
  gzipBuffer,
  predictChunkPointer,
  splitIntoSSTORE2Chunks,
  uploadChunksToSSTORE2,
} from "../src/index.ts";
import { gunzipSync } from "node:zlib";

const sample = new Uint8Array(MAX_SSTORE2_CHUNK_SIZE + 128);
for (let i = 0; i < sample.length; i++) sample[i] = i & 0xff;

const chunks = splitIntoSSTORE2Chunks(sample);
assert.equal(chunks.length, 2);
assert.equal(chunks[0].length, MAX_SSTORE2_CHUNK_SIZE);
assert.equal(chunks[1].length, 128);

const initCode = contentToInitCode(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
// 11-byte header + 4-byte content = 15 bytes = 30 hex chars + "0x"
assert.equal(initCode.length, 2 + 30);
assert.ok(initCode.startsWith("0x61000580600a3d393df300deadbeef"));

const ptr1 = predictChunkPointer(chunks[0]);
const ptr2 = predictChunkPointer(chunks[0]);
assert.equal(ptr1, ptr2);

const gz = gzipBuffer("hello moduleth sstore2");
assert.equal(gunzipSync(gz).toString("utf8"), "hello moduleth sstore2");

assert.equal(computeModuleId("official", "core").length, 66);
assert.equal(computeCapabilityId("transport").length, 66);

// Verify uploadChunksToSSTORE2 pins post-deploy getCode to receipt.blockNumber and retries lagging RPCs
{
  const payload = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
  const expectedRuntime = bytesToHex(concatBytes([new Uint8Array([0x00]), payload]));
  let getCodeCalls = 0;
  let seenBlockNumber: bigint | undefined;

  const mockPublicClient = {
    async getCode(args: { address: string; blockNumber?: bigint }) {
      getCodeCalls++;
      if (getCodeCalls === 1) return "0x"; // initial existence check
      seenBlockNumber = args.blockNumber;
      if (getCodeCalls === 2) return "0x"; // simulate lagging RPC replica on first verify
      return expectedRuntime;
    },
    async waitForTransactionReceipt() {
      return { status: "success", blockNumber: 42n };
    },
  };

  const mockWalletClient = {
    chain: undefined,
    async sendTransaction() {
      return `0x${"11".repeat(32)}`;
    },
  };

  const res = await uploadChunksToSSTORE2({
    publicClient: mockPublicClient as never,
    walletClient: mockWalletClient as never,
    data: payload,
    label: "retry-test",
  });
  assert.equal(res.deployedChunks, 1);
  assert.equal(res.reusedChunks, 0);
  assert.equal(seenBlockNumber, 42n);
  assert.equal(getCodeCalls, 3);
}

console.log("sstore2-utils tests passed");

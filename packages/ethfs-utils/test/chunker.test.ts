import assert from "node:assert/strict";
import {
  MAX_SSTORE2_CHUNK_SIZE,
  computeCapabilityId,
  computeModuleId,
  contentToInitCode,
  gzipBuffer,
  predictChunkPointer,
  splitIntoSSTORE2Chunks,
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

console.log("ethfs-utils tests passed");

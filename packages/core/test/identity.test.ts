import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildDelegationTypedData,
  recoverSessionDelegationSigner,
} from "../src/eth-crypto.ts";

const testPrivKey =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const account = privateKeyToAccount(testPrivKey);

const msg = {
  app: "0x1111111111111111111111111111111111111111",
  wallet: account.address,
  sessionPubKey: "0x04deadbeefcafebabe",
  issuedAt: 1700000000,
  expiresAt: 1700604800,
};

const typedData = buildDelegationTypedData(8453, msg);
const sig = await account.signTypedData(typedData);

const recovered = recoverSessionDelegationSigner(8453, msg, sig);
assert.equal(recovered, account.address.toLowerCase());

console.log("core EIP-712 zero-RPC delegation test passed");

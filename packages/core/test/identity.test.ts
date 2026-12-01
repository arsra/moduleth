import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildDelegationTypedData,
  recoverSessionDelegationSigner,
} from "../src/eth-crypto.ts";
import {
  isPendingWalletRequestError,
  isUserRejectedError,
} from "../src/identity.ts";

const testPrivKey =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const account = privateKeyToAccount(testPrivKey);

const msg = {
  app: "0x1111111111111111111111111111111111111111",
  appChainId: 31337,
  wallet: account.address,
  sessionPubKey: "0x04deadbeefcafebabe",
  issuedAt: 1700000000,
  expiresAt: 1700604800,
};

const typedData = buildDelegationTypedData(msg);
const sig = await account.signTypedData(typedData);

const recovered = recoverSessionDelegationSigner(msg, sig);
assert.equal(recovered, account.address.toLowerCase());

// Cross-chain replay check: verifying against a different appChainId must NOT match signer
const wrongChainRecovered = recoverSessionDelegationSigner(
  { ...msg, appChainId: 8453 },
  sig
);
assert.notEqual(wrongChainRecovered, account.address.toLowerCase());

assert.equal(isUserRejectedError({ code: 4001, message: "User rejected" }), true);
assert.equal(
  isPendingWalletRequestError({
    code: -32002,
    message: "Request of type 'wallet_requestPermissions' already pending",
  }),
  true
);

console.log("core EIP-712 zero-RPC delegation & wallet error tests passed");

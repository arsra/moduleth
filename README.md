# Moduleth

Maximally on-chain, composable web apps built from content-addressed `SSTORE2` bytecode chunks, dual-mode ERC-5219 (`web3://`) + ERC-8244 (`html()`) contract servers, Trystero WebRTC P2P rooms, and Automerge CRDT documents.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete protocol design and milestone tracker.

## Quickstart (Local Anvil Spine)

```bash
# 1. Build JS/Preact SSTORE2 bundles & typecheck packages
pnpm build

# 2. Boot local Anvil, deploy Moduleth contracts via Safe Singleton Factory,
#    upload gzipped bundles to SSTORE2 bytecode chunks, spawn starter apps, and start the ERC-5219 gateway:
pnpm dev:spine
```

Then open **http://127.0.0.1:3000/** in your browser and click **Open Isolated Origin** (or export a zero-gateway standalone `ERC-8244 .html` file directly from the contract).

## Running Tests

```bash
# Solidity contract suite (ModuleRegistry, ModulethApp ERC-5219 + gzip, ModulethFactory, BoardExtension)
pnpm test:contracts

# TypeScript unit tests (SSTORE2 chunker + EIP-712 zero-RPC signature recovery + modules)
pnpm -r --filter './packages/*' test

# End-to-end Anvil + SSTORE2 + ERC-5219 HTTP gateway verification
pnpm verify:spine
```

# AGENTS.md — Moduleth Contributor & Agent Guide

Read [ARCHITECTURE.md](./ARCHITECTURE.md) first for the protocol specification, contract design, and current Milestone tracker. Keep `ARCHITECTURE.md` updated whenever milestone scope or architectural invariants change.

---

## 1. Git, Branching & PR Workflow

- **Never commit directly to `main`.** Always branch from `main` using descriptive prefixes:
  - `feat/<slug>` — new modules, contract features, or gateway capabilities
  - `fix/<slug>` — bug fixes or security hardening
  - `docs/<slug>` / `chore/<slug>` — documentation, scripts, or tooling updates
- **Conventional Commits:** Use concise, scoped subjects (e.g., `feat(contracts): ...`, `fix(core): ...`, `feat(modules): ...`).
- **Pre-PR Verification Gate:** Every PR must pass all checks before opening or merging:
  ```bash
  pnpm build                          # Build ESM/Preact SSTORE2 .js + .js.gz bundles & typecheck
  pnpm test:contracts                 # Foundry unit test suite
  pnpm size:contracts                 # Enforce EIP-170 (<24,576 B runtime) & EIP-3860 (<49,152 B initcode)
  pnpm -r --filter './packages/*' test # Package unit tests + tsc --noEmit
  pnpm verify:spine                   # Full E2E Anvil + SSTORE2 + Subdomain/Path Gateway + CSP + ERC-8244 check
  ```
- **Review & Merge:** Open PRs via `gh pr create` targeting `main` once all verification checks pass.

---

## 2. Repository Map

- `contracts/src/` — Solidity (`^0.8.26`, Cancun, Solady + `SSTORE2ChunkReader`):
  - `ModuleRegistry.sol` — Append-only `official/*` and user `<namespace>/*` SSTORE2 module versions, `readModuleManifest`, and `validateComposition` capability graph validator.
  - `ModulethApp.sol` — EIP-1167 cloned app instance (ERC-5219 `request()`, ERC-8244 `html()`, `rawAsset()`, owner controls, `freeze()`, `renounceAndFreeze()`).
  - `ModulethRenderer.sol` — Stateless HTML, ES `<script type="importmap">`, ERC-8244 standalone loader, and on-chain `sha256` CSP renderer.
  - `ModulethFactory.sol` — Template catalog, deterministic `CREATE2` EIP-1167 app spawner (`freezeOnCreate`, `predictAppAddress`), and Launchpad server.
  - `utils/SSTORE2ChunkReader.sol` — Validates `0x00`-prefixed SSTORE2 chunks and concatenates `address[] pointers` via `extcodecopy`.
  - `extensions/` — Isolated `IModuleExtension` contracts (`BoardExtension.sol`); never use `delegatecall` for third-party modules.
- `packages/sstore2-utils/` — SSTORE2 24,575-byte chunker, `CREATE2` pointer predictor, content-addressed uploader via Safe Singleton Factory (`0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`), and typed contract ABIs (`abis.ts`).
- `packages/core/` — Tiny (~5 KB gzipped) Host Kernel: UI slots (`tab`, `header`, `drawer`), capability service container, EIP-6963 wallet discovery, local WebCrypto guest session key, and zero-RPC EIP-712 wallet delegation.
- `packages/modules/` — Official Preact/TS feature modules compiled to standalone ESM + `.gz` bundles for SSTORE2 chunks.
- `packages/web-host/` — Companion HTTP gateway supporting per-app subdomain Same-Origin isolation (`<0xAddr>.<chainId>.<domain>`), path fallback (`/app/:chainId/:addr/`), `DEPLOY_MANIFEST` configuration, immutable caching, and standalone ERC-8244 `.html` export.
- `scripts/` — `deploy.ts` (resumable multi-chain deployment + verification for Sepolia, Base Sepolia, Base, Mainnet, and Anvil), `publish-module.ts` (incremental `vN -> vN+1` official module publisher), `seed-local.ts`, `dev-spine.ts`, and `verify-spine.ts`.
- `deployments/` & `docs/` — Public network deployment manifests (`deployments/base-sepolia.json`) and design plans (`docs/milestone-4-launchpad-plan.md`).

---

## 3. Hard Invariants & Gotchas

1. **Build Before Seeding or E2E Tests:** `scripts/seed-local.ts` reads compiled `.js.gz` bundles from `packages/core/dist/` and `packages/modules/dist/` (and Foundry JSON artifacts from `contracts/out/`). Always run `pnpm build` and `forge build --root contracts` after modifying TS or Solidity before running `pnpm seed:local`, `pnpm dev:spine`, or `pnpm verify:spine`.
2. **Contract Size Discipline (EIP-170 / EIP-3860):** `forge test` does **not** fail when a contract exceeds 24,576 bytes—always run `pnpm size:contracts`. Keep HTML/string rendering inside `ModulethRenderer.sol` rather than `ModulethApp.sol`, and pass contract addresses into constructors rather than embedding `new LargeContract()` initcode inside `ModulethFactory.sol`.
3. **Binary-Safe ERC-5219 Decoding:** `IERC5219.request()` declares `string memory body` per standard, but carries raw binary `gzip` (`0x1f8b08...`) and `.wasm` bytes. Off-chain readers (`packages/web-host`) **must** ABI-decode `body` as `bytes` (`Hex`), never UTF-8 `string`, or binary bytes will be corrupted with `U+FFFD`.
4. **Standalone `rawAsset(string)` Selector Guard:** `ModulethRenderer.STANDALONE_LOADER_JS` calls `ModulethApp.rawAsset(string)` using selector `0xf494a84a`. Never alter `rawAsset(string)`'s signature without updating `STANDALONE_LOADER_JS` and the selector assertion in `contracts/test/Moduleth.t.sol`.
5. **Capability-Derived CSP:** `ModulethRenderer` locks gateway `script-src` to exact on-chain `sha256-...` hashes (no `'unsafe-inline'`) and restricts `connect-src` to `'self'` unless an active module provides/requires `transport` (`wss:`/`https:`), `rpc`, or `network`. Any new module that makes external network calls or loads WASM (`wasm` / `crdt` or `application/wasm` asset) **must** declare the corresponding capability in `ModuleRegistry` or browser CSP will block it.
6. **Keep `abis.ts` Synchronized:** Whenever external Solidity signatures change on `ModuleRegistry`, `ModulethApp`, or `ModulethFactory`, update `packages/sstore2-utils/src/abis.ts` in the same commit.
7. **`ModulethFactory.html()` Requires Plain `index.html`:** `ModulethFactory.html()` only serves `_launchpadIndexPointers` when `launchpadIndexGzipped == false` (otherwise it falls back to `_renderFallbackLaunchpadHtml()`). Keep the Launchpad index shell uncompressed and place heavy JS bundles in gzipped `_launchpadAssets`.
8. **Re-Sync CRDT / Store State After Subscribing in Preact Tabs:** Tab modules (`docs`, `whiteboard`, `chat`) open their CRDT/store handles in `setup()`, which begins P2P sync immediately. Always re-read `handle.getDoc()` / `store.getMessages()` inside `useEffect` right after calling `subscribe(...)` so fast WebRTC merges landing between initial render and `useEffect` cannot leave the UI stale.

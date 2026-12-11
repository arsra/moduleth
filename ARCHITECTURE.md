# Moduleth — Architecture & Milestone Specification

A maximally on-chain, composable web application protocol where feature bundles live as **content-addressed `SSTORE2` bytecode chunks**, smart contracts act as dual-mode **`web3://` (ERC-5219)** and **Contract-Hosted HTML (ERC-8244 `html()`)** servers that dynamically assemble ES importmaps, module manifests, and capability-derived CSPs, and spawned app instances run serverless P2P features (**Trystero** + **Automerge**) alongside optional on-chain state extensions.

---

## Milestone Progress & Session Handoff Tracker

- [x] **Milestone 1 — The End-to-End Spine** *(Completed)*
  - Monorepo scaffold (`pnpm` + Foundry `contracts/`)
  - `ModuleRegistry.sol`, `ModulethApp.sol`, `ModulethRenderer.sol` (dual-mode ERC-5219 `request()` + ERC-8244 standalone `html()` / `rawAsset()`, ERC-7618 `gzip`, dynamic `importmap`, on-chain capability-derived CSP with `sha256` script hashes, `freeze()` & `renounceAndFreeze()`), `ModulethFactory.sol` (`freezeOnCreate`), `BoardExtension.sol` + Foundry tests (`pnpm test:contracts`)
  - `@moduleth/sstore2-utils` SSTORE2 24,575-byte chunker/uploader via canonical Safe Singleton Factory (`0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`) + `SSTORE2ChunkReader.sol` assembly stitcher
  - `@moduleth/core` (`5.0 KB` gzipped Host Kernel: UI slots, service container, EIP-6963 multi-wallet discovery, instant WebCrypto guest key + zero-RPC EIP-712 wallet delegation) + `official/inspector` (`1.3 KB` gzipped Preact module)
  - `@moduleth/web-host` (subdomain-isolated `<0xAddr>.<chainId>.localhost` + path fallback ERC-5219 gateway + 1-click ERC-8244 `.html` export) + one-command local spine (`pnpm dev:spine` & `pnpm verify:spine`)
- [x] **Milestone 2 — The Standard Template (`trystero` + `chat` + `admin`)** *(Completed)*
  - `official/trystero` (`6.4 KB` gzipped + shared `vendor/trystero-nostr@1.js` chunk: `trystero/nostr` signaling, `CAP_TRANSPORT` capability so on-chain CSP permits `wss:`/`https:` signaling, deterministic room ID `moduleth:<chainId>:<appAddress>`, zero-socket Click-to-Enter IP privacy gate before connecting, header connectivity pill + settings popover, owner on-chain & user `localStorage` relay overrides, dual BYO TURN + `relay` IP-privacy mode)
  - `official/chat` (`4.4 KB` gzipped + `official/chat@1.manifest.json` schema: zero-RPC signed WebCrypto guest & EIP-712 wallet envelopes, creation/owner-configurable `p2p-sync` vs `ephemeral` history via `IndexedDB` + bounded catch-up sync)
  - `official/admin` (`6.3 KB` gzipped owner-only lazy-loaded drawer: edit title, schema-driven & raw JSON module configs reading `/manifests/...`, add/remove/upgrade modules from `ModuleRegistry` with pre-flight `validateComposition`, call `freeze()` or zero-owner `renounceAndFreeze()`)
- [x] **Milestone 3 — Rich Add-On Official Modules (`automerge` + `whiteboard` + `board` + `rpc`)** *(Completed)*
  - Deduplicated `@automerge/automerge/slim` (`3.5.0`) SSTORE2 vendor chunks (`vendor/automerge@3.js.gz` `15.8 KB` + `vendor/automerge@3.wasm.gz` `1.14 MB` across 47 SSTORE2 chunks with `application/wasm` + `Content-Encoding: gzip`; `CAP_CRDT` / `application/wasm` unlocks `'wasm-unsafe-eval'` + standalone `blob:` WASM fetch in on-chain CSP)
  - `official/automerge` (`7.4 KB` gzipped + `official/automerge@1.manifest.json`: dual ERC-5219 `./vendor/automerge@3.wasm` & ERC-8244 `window.__MODULETH_BLOB_ASSETS__` WASM initialization, pre-serialized Automerge Cookbook genesis bytes + `applyChanges` schema migrations, `Uint8Array` Trystero binary sync channel with `50 ms` broadcast throttle & WebRTC backpressure coalescing, cryptographic P2P write policies (`OP_AUTH` wallet verification + `OP_ATTEST` owner SHA-256 head attestations with offline guest relaying), zero-socket same-origin `BroadcastChannel` tab sync, and multi-tab-safe chunked `IndexedDB` persistence with head-tracked compaction)
  - `official/whiteboard` (`5.4 KB` gzipped + `official/whiteboard@1.manifest.json`: collaborative HiDPI canvas backed by an Automerge 3 CRDT document with endian-safe `Float32` `Uint8Array` stroke points, atomic `ImmutableString` fields, pen/line/rect/ellipse/eraser tools, color & width controls, per-author undo, clock-skew-safe observed-remove clear, configurable `epoch`, and PNG export)
  - `official/docs` (`7.0 KB` gzipped + `official/docs@1.manifest.json`: collaborative Markdown document editor backed by Automerge 3 multi-hunk `updateText` CRDT sync, native `OpId` cursor remapping, atomic `ImmutableString` metadata, formatting toolbar + shortcuts, safe zero-dep Preact preview with interactive checklists, configurable `epoch`, and `.md` export)
  - `official/rpc` (`4.0 KB` gzipped + `official/rpc@1.manifest.json`: `CAP_RPC` round-robin public JSON-RPC failover pool for Anvil `31337`, Base `8453`, Base Sepolia `84532`, Mainnet `1`, and Sepolia `11155111`, header health/settings popover, and `localStorage` custom RPC override shared with standalone ERC-8244 boot)
  - `official/board` (`4.4 KB` gzipped + `official/board@1.manifest.json`: zero-wallet guest reads via `official/rpc`, permanent on-chain announcements/posts via `BoardExtension.sol`, `owner-only` vs `anyone` policy support, owner `pinned` toggle, and automatic `official/admin` extension calldata derivation) + **Collaborative Workspace** template (`core + trystero + automerge + rpc + chat + docs + whiteboard + board`)
- [ ] **Milestone 4 — Self-Hosting Launchpad, Custom Uploader, Naming & Production Deploy** *(Next Up)*
  - Factory Launchpad UI served both at `/` on `@moduleth/web-host` *and* uploaded to `SSTORE2` chunks for `web3://<factory>/` + `html()`
  - Creation UX: **Born-Frozen (`freezeOnCreate`) toggle**, **in-browser WebWorker `CREATE2` vanity salt miner** (`0x0000…` app prefixes via `predictAppAddress`), and **1-click standalone `app.html` download**
  - Naming UX: **1-click ENS (`web3://` ERC-6821 `contenthash`) & Wei Name Service (`.wei` -> `<name>.wei.limo`) binding helpers**
  - In-browser `.js` drag-and-drop (`CompressionStream('gzip')` -> `SSTORE2` chunks -> `ModuleRegistry`) + CLI custom module starter template (illustrated by a `<2 KB` deterministic `<namespace>/telegram-chat` "Audacious / 1920s Telegram" wire-constrained sample module)
  - Wildcard subdomain DNS (`*.<chain>.<gateway>`) + Sepolia / Base Sepolia / Base Mainnet deployment & verification scripts (`scripts/deploy.ts` completed)

---

## 1. Core Architectural Decisions

| Area | Decision |
| :--- | :--- |
| **Module Primitive** | **Direct `SSTORE2` chunk pointers + manifest + optional isolated `IModuleExtension` contract.** Stateless client modules (Trystero, Chat, Whiteboard) need zero custom Solidity (`extension = address(0)`), avoiding `delegatecall` storage-collision risks when mixing third-party modules. |
| **On-Chain Serving** | **Dual-mode ERC-5219 (`request`) + Draft ERC-8244 (`html`).** ERC-5219 `/` serves `index.html` with relative `./modules/*` & `./vendor/*` `SSTORE2` streaming; ERC-8244 `html()` returns a single-call self-bootstrapping document that fetches `rawAsset()` over JSON-RPC, decompresses via `DecompressionStream('gzip')`, and mounts `blob:` importmaps (compatible with `wei.limo`, `w4eth.io`, and offline `cast call ... > app.html`). |
| **Security & CSP** | **Subdomain Same-Origin Isolation + On-Chain Capability-Derived CSP.** Gateway serves each app on `<0xAddr>.<chainId>.<domain>` to sandbox `IndexedDB`/`localStorage`/WebCrypto keys. `ModulethRenderer` computes exact `sha256-...` script hashes on-chain (zero `'unsafe-inline'` in gateway mode) and derives `connect-src` and `'wasm-unsafe-eval'` strictly from active module capabilities. |
| **Compression & Assets** | **Deduplicated `CREATE2` content-addressed `SSTORE2` vendor ESMs/WASM + ERC-7618 (`Content-Encoding: gzip`).** Shared deps (`preact`, `trystero`, `@automerge/automerge`) are deployed once via Safe Singleton Factory (`0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`); feature and custom modules stay ~2–8 KB gzipped. |
| **Browser Composition** | **Tiny (~5 KB) Host Kernel + UI Slots + Shared Service Container.** Modules export `setup(ctx)` / `slots` (`mount(el, ctx)`) so modules added *after* creation automatically wire into tabs/header slots and share live singletons (e.g., one Trystero WebRTC room). |
| **Registry & Validation** | **Singleton `ModuleRegistry` (`official/*` + permissionless user namespaces)** with **append-only immutable versions** and **on-chain `provides` / `requires` capability validation** on create and upgrade. |
| **Templates & Factory** | **Open Template Catalog + Copy-on-Spawn EIP-1167 (`CREATE2`) App Clones.** Templates are starter blueprints; each spawned app owns an independent copy of its module list and configs, with deterministic `predictAppAddress` for vanity salt mining. |
| **Upgrades & Trust** | **Owner-controlled upgrades + atomic `freezeOnCreate` + `freeze()` / `renounceAndFreeze()`.** Supports iterative setup (EOA, Safe, Timelock) *or* genesis-immutable zero-admin deployments (`tacit.wei` style); shell UI displays live upgradeability vs. frozen status. |
| **Per-Module Config** | **On-chain JSON config per module + Manifest `configSchema` (+ ABI bytes hook for extensions).** Powers creation-time and post-creation options (e.g., `historyMode: "p2p-sync" \| "ephemeral"` on Chat) injected straight into `/`. |
| **P2P Connectivity & TURN** | **`trystero/nostr` default**, deterministic room IDs (`moduleth:<chainId>:<appAddress>`), owner on-chain + user local Nostr relay overrides, and **dual BYO TURN** (per-user `localStorage` TURN + IP-hiding `relay` mode + owner `turnCredentialsUrl` for short-lived off-chain tokens or public `coturn`). |
| **Identity & Wallets** | **Instant local WebCrypto session keypair** (zero-friction guests) + **optional one-time EIP-712 wallet delegation** via **EIP-6963** + `window.ethereum` (ready for `kohaku-extension` & mainstream wallets) with zero per-message popups and zero runtime RPC calls. |
| **CRDT Layer** | **Real `@automerge/automerge/slim` v3 (`SSTORE2` ESM + on-chain WASM or SHA-256-verified CDN WASM fallback)** paired with a reusable Automerge-over-Trystero binary sync service (`Uint8Array` action channel, `OP_AUTH`/`OP_ATTEST` write policies, zero-socket `BroadcastChannel` tab sync, and multi-tab chunked `IndexedDB` compaction). |
| **Creation, Admin & Host** | **On-chain Factory Launchpad (`web3://<factory>/`) + lazy-loaded Owner Drawer (`official/admin`)** + **full companion HTTPS host** serving the Launchpad at `/`, subdomain-isolated apps at `<0xAddr>.<chainId>.<domain>`, and standalone ERC-8244 `.html` exports. |
| **Target Chains & Stack** | **Sepolia, Base Sepolia & Base Mainnet** (plus any EVM chain with canonical Safe Singleton Factory `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`); **Foundry (Solidity/Solady) + TypeScript + Preact + Vite + CSS variables**; **CLI (`scripts/deploy.ts`) + in-browser `CompressionStream('gzip')` uploader**. |

---

## 2. Smart Contract Design

### 2.1 Direct `SSTORE2` Content-Addressed Storage
- **Canonical `CREATE2` Chunk Deployer:** `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7` (Safe Singleton Factory, live on Ethereum Mainnet, Sepolia, Base Mainnet, Base Sepolia, Optimism, Arbitrum, and etched on local Anvil).
- Bundles and manifests are split into `<= 24,575`-byte chunks (`0x00` `STOP` prefix + raw payload) deployed deterministically with `bytes32("Moduleth")` salt. Unchanged chunks automatically deduplicate across versions and re-deploys with zero mutable filename collisions.
- `SSTORE2ChunkReader.sol` validates `code.length >= 2 && code[0] == 0x00` at publish time and concatenates `address[] pointers` in a single contiguous `extcodecopy` assembly pass at read time.

### 2.2 `ModuleRegistry.sol`
- **Namespaces:**
  - `official/<slug>`: Controlled by registry owner.
  - `<namespace>/<slug>`: Claimable permissionlessly per creator (`claimNamespace(string namespace)` or auto-claimed on first `publishModule`).
- **Append-Only Versions (`uint32 version` starting at `1`):**
  - Stores `kind` (`"kernel"`, `"service"`, `"tab"`), `label`, `entrySpecifier`, `address[] manifestPointers` (readable via `readModuleManifest(moduleId, version)`), `bytes32[] provides`, `bytes32[] requires`, `address extension`, `AssetRef[] assets` (`address[] pointers`), and `ImportEntry[] imports`.
- **Capability Graph Validation & CSP Inputs:**
  - `validateComposition(ModuleRef[] calldata modules)` ensures a `"kernel"` provider is present, no duplicate `moduleId`s exist, and the union of `provides` satisfies every module's `requires`.
  - Standard capability hashes (`transport`, `crdt`, `wasm`, `rpc`, `network`) also drive capability-scoped `Content-Security-Policy` generation.

### 2.3 `ModulethApp.sol` & `ModulethRenderer.sol`
- **State (`ModulethApp`):** `owner`, `frozen`, `appTitle`, active `ModuleRef[]`, and `mapping(bytes32 moduleId => string configJson)`.
- **Owner Controls (disabled permanently when `frozen == true`, including via creation-time `freezeOnCreate`):**
  - `setModules(ModuleRef[] calldata nextModules, ModuleConfigInput[] calldata configs)` (every config must target a module in `nextModules`, else `ModuleNotInstalled`; configs of removed modules are cleared so a re-add starts clean; a removed extension's `onUninstall` runs best-effort with a fixed 200,000 gas stipend and no return-data copy, so a hostile extension cannot block removal)
  - `setModuleConfig(bytes32 moduleId, string calldata configJson, bytes calldata extensionData)`
  - `setTitle(string calldata newTitle)` (titles are capped at `MAX_TITLE_LENGTH = 128` bytes, also enforced in `initialize`, bounding the gas of every page that renders titles)
  - `transferOwnership(address newOwner)`
  - `freeze()` (locks app while preserving `owner` address for read-only identity in extensions like `BoardExtension`)
  - `renounceAndFreeze()` (atomically sets `owner = address(0)` and `frozen = true`)
- **ERC-5219 / ERC-6944 Serving (`resolveMode() = "5219"`):**
  - `GET /`: Delegates to `ModulethRenderer.renderIndex(...)` to emit an HTML5 shell with `sha256`-hashed `<script type="importmap">`, `<script id="moduleth-boot" type="application/json">`, `sha256`-hashed `<script type="module">`, and capability-derived `Content-Security-Policy` header (`connect-src 'self'` unless `transport`/`rpc`/`network` capabilities are present; `'wasm-unsafe-eval'` only when WASM/CRDT is present).
  - `GET /modules/...` and `GET /vendor/...`: Streams raw or gzipped bytes from `SSTORE2` chunks via `SSTORE2ChunkReader` with `Content-Type`, optional `Content-Encoding: gzip` (ERC-7618), and `Cache-Control: public, max-age=31536000, immutable`. Serves implicit `official/admin` only while `!frozen`.
  - `GET /manifests/<namespace>/<slug>.json`: Streams module manifest/schema JSON from `SSTORE2` chunks.
- **ERC-8244 Standalone Serving (`html()` + `rawAsset(routePath)`):**
  - `html()` delegates to `ModulethRenderer.renderStandalone(...)` to return a single-call self-bootstrapping HTML document containing on-chain `sha256` digests for every SSTORE2 asset, an inline JSON-RPC/EIP-1193 loader (`window.ethereum` -> user-saved `localStorage` -> public RPC failover pool -> manual RPC prompt; never auto-dialing untrusted `?rpc=` query params) that verifies `SHA-256` before `DecompressionStream('gzip')` `Blob` URL importmap assembly, and a post-bootstrap `<meta http-equiv="Content-Security-Policy">` lock that revokes `'unsafe-inline'` before module execution.

### 2.4 `ModulethFactory.sol` & `BoardExtension.sol`
- **`ModulethFactory`:** Open template catalog (`official` + community templates; `defaultConfigs` must target `baseModules`, else `ModuleNotInTemplate`), `createApp(..., bool freezeOnCreate)` and `createCustomApp(..., bool freezeOnCreate)` deploying deterministic `CREATE2` EIP-1167 clones, `predictAppAddress` for vanity salt mining, `totalApps` counter + creator-scoped `getAppsByCreator` (`AppCreated` events for optional external indexing; no global third-party app listing), and ERC-5219 / ERC-8244 Launchpad serving.
- **`BoardExtension`:** Isolated `IModuleExtension` storing per-app posting policies (`owner-only` vs `anyone`) and permanent on-chain announcements/posts.

---

## 3. Post-V1 Privacy Roadmap Notes (Kohaku / Stealth)
- `@moduleth/core` includes **EIP-6963** provider discovery from Milestone 1 so `kohaku-extension` and privacy-preserving wallets connect natively, while ERC-8244 `html()` + `renounceAndFreeze()` give privacy frontends the exact zero-gateway, zero-admin censorship resistance of deployments like `tacit.wei`.
- Future composable modules (`official/stealth-pay` via ERC-5564 ~3 KB secp256k1 math, ZK WASM provers, `@kohaku-eth/plugins` Host adapter, or stylometry-scrubbing chat modules using deterministic wire schemas rather than external CDN LLM weights) attach cleanly via `setModules()` with zero changes to `ModulethApp.sol` or `@moduleth/core`.

# Moduleth — Architecture & Milestone Specification

A maximally on-chain, composable web application protocol where feature bundles live in **EthFS (`FileStore`)**, smart contracts act as multi-route **`web3://` (ERC-5219)** servers that dynamically assemble ES importmaps and module manifests, and spawned app instances run serverless P2P features (**Trystero** + **Automerge**) alongside optional on-chain state extensions.

---

## Milestone Progress & Session Handoff Tracker

- [x] **Milestone 1 — The End-to-End Spine** *(Completed)*
  - Monorepo scaffold (`pnpm` + Foundry `contracts/`)
  - `ModuleRegistry.sol`, `ModulethApp.sol` (ERC-5219 + ERC-7618 `gzip` + dynamic `importmap` + `freeze()`), `ModulethFactory.sol`, `BoardExtension.sol` + Foundry tests (`pnpm test:contracts`)
  - `@moduleth/ethfs-utils` chunker/uploader + local Anvil `FileStore` (`0xFe1411d6864592549AdE050215482e4385dFa0FB`)
  - `@moduleth/core` (`4.3 KB` gzipped Host Kernel: UI slots, service container, EIP-6963 multi-wallet discovery, instant WebCrypto guest key + zero-RPC EIP-712 wallet delegation) + `official/inspector` (`1.3 KB` gzipped Preact module)
  - `@moduleth/web-host` (binary-safe `/app/:chainId/:appAddress/` ERC-5219 gateway) + one-command local spine (`pnpm dev:spine` & `pnpm verify:spine`)
- [ ] **Milestone 2 — The Standard Template (`trystero` + `chat` + `admin`)** *(Next Up)*
  - `official/trystero` (`trystero/nostr` signaling, deterministic room ID, dual BYO TURN + `relay` IP-privacy mode)
  - `official/chat` (signed guest/wallet envelopes, creation/owner-configurable `p2p-sync` vs `ephemeral` history via `IndexedDB` + bounded catch-up sync)
  - `official/admin` (owner-only lazy-loaded drawer: edit module configs, add/remove/upgrade modules, call `freeze()`)
- [ ] **Milestone 3 — Rich Add-On Official Modules (`automerge` + `whiteboard` + `board`)**
  - Package `@automerge/automerge` WASM + JS into EthFS (`application/wasm` + `Content-Encoding: gzip`)
  - `official/automerge` shared CRDT-over-Trystero binary sync service (`Uint8Array` action channel + `IndexedDB` snapshots)
  - `official/whiteboard` collaborative canvas backed by an Automerge document
  - `official/board` UI reading/posting permanent on-chain announcements via `BoardExtension.sol`
- [ ] **Milestone 4 — Self-Hosting Launchpad, Custom (BYO) Uploader & Base Sepolia Deploy**
  - Factory Launchpad UI served both at `/` on `@moduleth/web-host` *and* uploaded to EthFS for `web3://<factory>/`
  - In-browser `.js` drag-and-drop (`CompressionStream('gzip')` -> EthFS `FileStore` -> `ModuleRegistry`) + CLI custom module starter template
  - Base Sepolia / Base Mainnet deployment & verification scripts

---

## 1. Core Architectural Decisions

| Area | Decision |
| :--- | :--- |
| **Module Primitive** | **EthFS frontend bundle(s) + manifest + optional isolated `IModuleExtension` contract.** Stateless client modules (Trystero, Chat, Whiteboard) need zero custom Solidity (`extension = address(0)`), avoiding `delegatecall` storage-collision risks when mixing third-party modules. |
| **On-Chain Serving** | **ERC-6860 / ERC-6944 / ERC-5219 (`resolveMode = "5219"`).** `/` dynamically generates `index.html` with an ES `<script type="importmap">` and boot JSON; `./modules/*` and `./vendor/*` stream individual chunks from EthFS `FileStore` on demand. |
| **Compression & Assets** | **Deduplicated shared EthFS vendor ESMs/WASM + ERC-7618 (`Content-Encoding: gzip`).** Shared deps (`preact`, `trystero`, `@automerge/automerge`) are stored once in EthFS; feature and custom modules stay ~2–8 KB gzipped. |
| **Browser Composition** | **Tiny (~4 KB) Host Kernel + UI Slots + Shared Service Container.** Modules export `setup(ctx)` / `slots` (`mount(el, ctx)`) so modules added *after* creation automatically wire into tabs/header slots and share live singletons (e.g., one Trystero WebRTC room). |
| **Registry & Validation** | **Singleton `ModuleRegistry` (`official/*` + permissionless user namespaces)** with **append-only immutable versions** and **on-chain `provides` / `requires` capability validation** on create and upgrade. |
| **Templates & Factory** | **Open Template Catalog + Copy-on-Spawn EIP-1167 (`CREATE2`) App Clones.** Templates are starter blueprints; each spawned app owns an independent copy of its module list and configs. |
| **Upgrades & Trust** | **Owner-controlled module/config upgrades + one-way `freeze()`.** Composes naturally with EOA, Safe multisig, or `TimelockController` owners; shell UI displays live upgradeability vs. frozen status. |
| **Per-Module Config** | **On-chain JSON config per module + Manifest `configSchema` (+ ABI bytes hook for extensions).** Powers creation-time and post-creation options (e.g., `historyMode: "p2p-sync" \| "ephemeral"` on Chat) injected straight into `/`. |
| **P2P Connectivity & TURN** | **`trystero/nostr` default**, deterministic room IDs (`moduleth:<chainId>:<appAddress>`), owner on-chain + user local Nostr relay overrides, and **dual BYO TURN** (per-user `localStorage` TURN + IP-hiding `relay` mode + owner `turnCredentialsUrl` for short-lived off-chain tokens or public `coturn`). |
| **Identity & Wallets** | **Instant local WebCrypto session keypair** (zero-friction guests) + **optional one-time EIP-712 wallet delegation** via **EIP-6963** + `window.ethereum` (ready for `kohaku-extension` & mainstream wallets) with zero per-message popups and zero runtime RPC calls. |
| **CRDT Layer** | **Real `@automerge/automerge` (WASM + ESM in EthFS)** paired with a reusable Automerge-over-Trystero binary sync service (`Uint8Array` action channel + `IndexedDB` snapshots). |
| **Creation, Admin & Host** | **On-chain Factory Launchpad (`web3://<factory>/`) + lazy-loaded Owner Drawer (`official/admin`)** + **full companion HTTPS host** serving the Launchpad at `/` and an embedded ERC-5219 gateway at `/app/<chainId>/<appAddress>/`. |
| **Target Chains & Stack** | **Base** first (Base Sepolia + Base Mainnet + local Anvil `FileStore` at `0xFe1411d6864592549AdE050215482e4385dFa0FB`); **Foundry (Solidity/Solady) + TypeScript + Preact + Vite + CSS variables**; **CLI + in-browser `CompressionStream('gzip')` uploader**. |

---

## 2. Smart Contract Design

### 2.1 Canonical EthFS Integration
- **Canonical `FileStore` Address:** `0xFe1411d6864592549AdE050215482e4385dFa0FB` (identical on Base Mainnet, Base Sepolia, Ethereum Mainnet, Sepolia, Optimism, and local Anvil).
- Consumer contracts call `IFileStore(fileStore).getFile(filename).read()` (or `readFile(filename)`) to retrieve stitched SSTORE2 bytecode chunks.

### 2.2 `ModuleRegistry.sol`
- **Namespaces:**
  - `official/<slug>`: Controlled by registry owner.
  - `<namespace>/<slug>`: Claimable permissionlessly per creator (`registerNamespace(string namespace)`).
- **Append-Only Versions (`uint32 version` starting at `1`):**
  - Stores `kind` (`"kernel"`, `"service"`, `"tab"`), `label`, `entrySpecifier`, `manifestEthfsFile`, `bytes32[] provides`, `bytes32[] requires`, `address extension`, `AssetRef[] assets`, and `ImportEntry[] imports`.
- **Capability Graph Validation:**
  - `validateComposition(ModuleRef[] calldata modules)` ensures a `"kernel"` provider is present, no duplicate `moduleId`s exist, and the union of `provides` satisfies every module's `requires`.

### 2.3 `ModulethApp.sol` (EIP-1167 Spawned App Server)
- **State:** `owner`, `frozen`, `appTitle`, active `ModuleRef[]`, and `mapping(bytes32 moduleId => string configJson)`.
- **Owner Controls (disabled permanently after `freeze()`):**
  - `setModules(ModuleRef[] calldata nextModules, ModuleConfigInput[] calldata configs)`
  - `setModuleConfig(bytes32 moduleId, string calldata configJson, bytes calldata extensionConfig)`
  - `setTitle(string calldata newTitle)`
  - `transferOwnership(address newOwner)`
  - `freeze()`
- **ERC-5219 / ERC-6944 Serving (`resolveMode() = "5219"`):**
  - `GET /`: Returns HTML5 shell with dynamically generated `<script type="importmap">` (using relative `./` paths) + `<script id="moduleth-boot" type="application/json">` + `<script type="module">import "@moduleth/core";</script>`.
  - `GET /modules/...` and `GET /vendor/...`: Streams raw or gzipped bytes from EthFS `FileStore` with `Content-Type` and optional `Content-Encoding: gzip` (ERC-7618), plus `Cache-Control: public, max-age=31536000, immutable`. Also serves the latest `official/admin` bundle on non-frozen apps so the owner can lazy-load admin controls without bloating regular visitors.
  - `GET /manifests/<slug>`: Streams module manifest/schema JSON from EthFS.

### 2.4 `ModulethFactory.sol` & `BoardExtension.sol`
- **`ModulethFactory`:** Open template catalog (`official` + community templates), `createApp(...)` deploying deterministic `CREATE2` EIP-1167 clones, app indexing, and ERC-5219 Launchpad serving.
- **`BoardExtension`:** Isolated `IModuleExtension` storing per-app posting policies (`owner-only` vs `anyone`) and permanent on-chain announcements/posts.

---

## 3. Post-V1 Privacy Roadmap Notes (Kohaku / Stealth)
- `@moduleth/core` includes **EIP-6963** provider discovery from Milestone 1 so `kohaku-extension` and privacy-preserving wallets connect natively.
- Future composable modules (`official/stealth-pay` via ERC-5564 ~3 KB secp256k1 math, or `@kohaku-eth/plugins` Host adapter) attach cleanly via `setModules()` with zero changes to `ModulethApp.sol` or `@moduleth/core`.

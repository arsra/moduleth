# Milestone 4 Part 1 — On-Chain Factory Launchpad UI (Design & Implementation Plan)

> **Status:** Planned / Paused prior to initial public preview. Ready to implement on a follow-up feature branch without any Solidity contract redeploy.

## Goal

Design and ship the **100% on-chain Moduleth Factory Launchpad UI** as a new `@moduleth/launchpad` workspace package uploaded to our **existing** `ModulethFactory` contracts (including Base Sepolia `0xc732886cd1f66a17b0ff5092f04f526093664ed4`) via `setLaunchpadAssets(...)` — with **zero Solidity contract redeploys**.

Once uploaded, the exact same on-chain Launchpad works cleanly across all three delivery surfaces:
1. **`https://<factory>.84532.w3link.io/`** (ERC-5219 public gateway)
2. **`factory.html()`** (ERC-8244 single-call standalone HTML — e.g. `cast call ... > launchpad.html`, `/standalone/:chainId/:factory.html`, `wei.limo`, `w4eth.io`)
3. **`@moduleth/web-host` `/`** (as well as `/factory/:chainId/:factory/` and `<factory>.factory.<chainId>.<domain>`, while keeping the existing zero-JS static Companion Gateway page available at `/gateway`)

The Launchpad strictly honors the privacy/indexing decision from PR #8: **never** displays a global third-party app feed. It focuses cleanly on:
- **Create App**: official template picker (`p2p-space`, `spine-starter`, `collab-workspace`) + custom module composer with automatic latest-version selection (via `extraModules` overrides), schema-driven initial configs, `freezeOnCreate` toggle, and an in-browser WebWorker `CREATE2` vanity salt miner.
- **My Apps**: wallet-scoped `factory.getAppsByCreator(wallet)` dashboard with live on-chain metadata, `w3link.io` / isolated-origin / path links, and 1-click client-side ERC-8244 `.html` download.
- **Open by Address & Official Demos**: zero-wallet direct contract opener & inspector plus a compact **Official Demos** strip (stamped from the deploy manifest's curated `sampleApp` and `workspaceApp`), each with gateway links and 1-click `.html` download.

Out of scope for Part 1 (planned follow-ups): ENS/`.wei` naming helpers and the in-browser `.js` module uploader.

---

## Core Architectural Decisions

### 1. Plain `index.html` (`launchpadIndexGzipped = false`) + Gzipped Content-Hashed Asset (`launchpad/app-<hash8>.js`)

In the deployed `ModulethFactory.sol`, `html()` only returns `_launchpadIndexPointers` when `!launchpadIndexGzipped` (otherwise it falls back to `_renderFallbackLaunchpadHtml()`). Keeping `index.html` as a tiny **~3.5 KB uncompressed UTF-8 shell (1 SSTORE2 chunk)** and placing the Preact bundle in a content-hashed **gzipped** asset (`launchpad/app-<hash8>.js`, ~18–24 KB -> **1 SSTORE2 chunk**) gives us:
- Full `factory.html()` ERC-8244 standalone support (via a tiny SHA-256-verified RPC fallback loader inside `index.html`),
- Fast cached ERC-5219 loading (`Cache-Control: immutable` with hash-busted `routePath` on future Launchpad updates), and
- Cross-chain SSTORE2 chunk deduplication (the JS bundle is 100% network-agnostic; only the 1-chunk `index.html` boot JSON is stamped per network).

### 2. Strict CSP & `w3link.io` Script Shim Compatibility

`ModulethFactory.request()` does not emit an HTTP `Content-Security-Policy` header from Solidity, so the Launchpad enforces a strict `<meta http-equiv="Content-Security-Policy">` immediately after `<meta charset="utf-8"/>`:

```text
default-src 'self'; base-uri 'none'; object-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; script-src 'self' blob: 'sha256-<fallbackHash>'
```

- **Zero `'unsafe-inline'`** and **zero inline event handlers** (`onerror`/`onclick`): any gateway-injected inline `<script>` shim from `w3link.io` is blocked cleanly rather than executing inside a wallet-connected deployment UI.
- **Zero inline-script dependency on the ERC-5219 happy path**: `<script id="mth-lp-entry" type="module" src="./launchpad/app-<hash8>.js"></script>` loads directly under `script-src 'self'`.
- **Proxy-safe standalone fallback script**: the small classic `<script>` (which only triggers on `file:` or if `#mth-lp-entry` fails to load) avoids raw `<`, `&`, and `web3://` literals inside string constants so HTML proxies cannot alter its bytes and break its `'sha256-...'` digest.
- **State/hash-based navigation only** (no `history.pushState` pathname mutations): avoids colliding with `w3link.io` or `/factory/:chainId/:addr/` relative paths.

### 3. Solady `LibClone` 53-Byte Initcode for `CREATE2` Vanity Miner

`ModulethFactory` uses Solady's `LibClone.cloneDeterministic` (53-byte creation bytecode `0x602c3d8160093d39f33d3d3d3d363d3d37363d73 || impl(20B) || 0x5af43d3d93803e602a57fd5bf3`), **not** OpenZeppelin's 55-byte EIP-1167 bytecode, and computes `effectiveSalt = keccak256(abi.encode(creator, salt))`. The WebWorker implements this exact Solady formula and confirms the mined salt via a single `eth_call` to `factory.predictAppAddress(creator, salt)` + `eth_getCode === "0x"` collision check before spawning.

### 4. Curated Official Demos & `@moduleth/web-host` `/gateway` Route

- **Official Demos (`featuredApps`)**: `scripts/publish-launchpad.ts` stamps the deploy manifest's curated `sampleApp` and `workspaceApp` into `moduleth-launchpad-boot` so zero-wallet visitors see a compact **Official Demos** strip while strictly omitting all third-party apps.
- **`@moduleth/web-host` routing**:
  - `/` serves the interactive on-chain Launchpad from `factory.request([], [])` (with `/launchpad/*` proxying to `factory.request(["launchpad", ...])`), falling back cleanly to the static gateway home if no Launchpad is uploaded or RPC is unreachable.
  - `/gateway` keeps the existing zero-JS static Companion Gateway page (manifest contract addresses, `/open` HTML form, and Official Demos) always available for diagnostics and no-JS access.
  - All existing routes (`/open`, `/standalone/...`, `/app/...`, `/factory/...`, `/health`, and wildcard subdomains) stay intact.

---

## Architecture Overview

```mermaid
flowchart TD
    subgraph Build["Build Time (packages/launchpad)"]
        W["src/vanity-worker.ts<br/>(Solady LibClone CREATE2)"] -->|esbuild IIFE string| APP["src/index.tsx (Preact UI)"]
        APP -->|esbuild ESM + gzip -9| GZ["dist/app.js.gz (~20 KB, 1 chunk)"]
        GZ -->|sha256 + hash8| META["dist/app.meta.json"]
    end

    subgraph Publish["Publish Time (scripts/publish-launchpad.ts)"]
        META --> HTML["Generate plain index.html (~3.5 KB, 1 chunk)<br/>+ network boot JSON + sha256 meta CSP"]
        HTML -->|SSTORE2 CREATE2| IDX_PTR["indexPointers (gzipped: false)"]
        GZ -->|SSTORE2 CREATE2<br/>deduplicated cross-chain| APP_PTR["launchpad/app-&lt;hash8&gt;.js (gzipped: true)"]
        IDX_PTR --> SET["factory.setLaunchpadAssets(...)"]
        APP_PTR --> SET
    end

    subgraph Serving["Runtime Delivery (Zero Contract Redeploy)"]
        SET --> W3["w3link.io<br/>https://&lt;factory&gt;.84532.w3link.io/"]
        SET --> WH["@moduleth/web-host<br/>/ &amp; /launchpad/* &amp; /factory/..."]
        SET --> SA["ERC-8244 factory.html()<br/>file:// · wei.limo · /standalone/..."]
        W3 -->|"script src='./launchpad/app-hash8.js'"| RUN["Preact Launchpad App"]
        WH -->|"script src='./launchpad/app-hash8.js'"| RUN
        SA -->|"fallback eth_call factory.request()<br/>+ SHA-256 verify + DecompressionStream"| RUN
    end
```

---

## Proposed Changes

### 1. SSTORE2 Utilities & ABI Sync (`packages/sstore2-utils`)

- **`packages/sstore2-utils/src/abis.ts`**: Add the existing public getters on `ModulethFactory` (`registry()`, `appImplementation()`, `launchpadIndexGzipped()`, `owner()`) to `modulethFactoryAbi`.

---

### 2. New Package: `@moduleth/launchpad` (`packages/launchpad`)

Standalone, zero-viem, Preact + esbuild workspace package matching the conventions and dark/light CSS variable design system of `@moduleth/core` and `@moduleth/modules`:

- **`package.json` & `tsconfig.json`**: `preact`, `@noble/hashes`, `esbuild`; `build` and `test` scripts wired into root workspace `pnpm build` / `pnpm test`.
- **`scripts/build.ts`**:
  1. Compiles `src/vanity-worker.ts` via `esbuild` (`format: "iife"`, `minify: true`, `write: false`) into `__VANITY_WORKER_CODE__`.
  2. Compiles `src/index.tsx` via `esbuild` (`bundle: true`, `format: "esm"`, `minify: true`) into `dist/app.js` + `dist/app.js.gz` + `dist/app.meta.json` (`routePath`, `sha256`, `rawBytes`, `gzipBytes`).
- **`src/html.ts`**: Pure generator `renderLaunchpadIndexHtml(params)` emitting plain UTF-8 `index.html` (`launchpadIndexGzipped = false`) with:
  - `<meta http-equiv="Content-Security-Policy">` with exact `'sha256-...'` digest of the fallback script,
  - `<script id="moduleth-launchpad-boot" type="application/json">` (`chainId`, `factory`, `registry`, `appImplementation`, `assetPath`, `assetSha256`, `assetGzipped`, `featuredApps`),
  - `<script id="mth-lp-entry" type="module" src="./launchpad/app-<hash8>.js"></script>`,
  - Minified classic `<script>` ERC-8244 RPC fallback calling `factory.request(assetPath.split("/"), [])`, verifying `SHA-256`, decompressing via `DecompressionStream("gzip")`, and mounting a `blob:` module.
- **`src/abi.ts`**: Zero-dependency ABI encoders/decoders for `ModulethFactory`, `ModuleRegistry`, and `ModulethApp` (`getTemplates`, `getAppsByCreator`, `predictAppAddress`, `createApp`, `createCustomApp`, `getModuleSummaries`, `getModuleVersion`, `readModuleManifest`, `validateComposition`, `appTitle`, `frozen`, `owner`, `getActiveModules`, `html`, `request`), plus `MAX_TITLE_BYTES = 128`, `titleByteLength`, and `deriveExtensionCalldata("official/board", configJson)`.
- **`src/rpc.ts`**: Lightweight JSON-RPC failover client sharing `DEFAULT_PUBLIC_RPC_POOLS` and the `moduleth:rpc:<chainId>` `localStorage` keys with `official/rpc` and `ModulethRenderer`, with bounded read concurrency (max 6 in-flight).
- **`src/wallet.ts`**: EIP-6963 multi-wallet discovery (`window.ethereum` fallback), `ensureWalletChain` (`wallet_switchEthereumChain` + `wallet_addEthereumChain`), and receipt polling.
- **`src/create2.ts` & `src/vanity-worker.ts`**: Solady `LibClone` 53-byte EIP-1167 `CREATE2` prediction + WebWorker vanity prefix/suffix miner with main-thread chunked fallback.
- **`src/composer.ts`**:
  - Template + automatic latest-version resolution: initializes base modules to `summary.latestVersion` (tagging `v1 -> v2 latest` for modules like `official/trystero@2` and `official/docs@2` on Base Sepolia), pre-populates `tpl.defaultConfigs`.
  - Real-time client-side capability graph check (`provides` vs `requires` + `kernel`) with 1-click auto-add of required services (`docs`/`whiteboard` -> `automerge` + `trystero`; `board` -> `rpc`).
  - Transaction planner: emits `createApp(templateId, title, extraModules, configOverrides, salt, freezeOnCreate)` when all template base modules remain selected (passing version upgrades + additions in `extraModules`), and automatically routes to `createCustomApp(...)` when starting from scratch or removing any template base module.
- **`src/links.ts`**: Context-aware URL builder (`w3link.io`, `@moduleth/web-host` isolated origin + path fallback, `web3://` URI) and 100% client-side `downloadStandaloneHtml` (calls `app.html()` over JSON-RPC -> `Blob` download, working identically on `w3link.io`, `@moduleth/web-host`, and `file://`).
- **`src/index.tsx` & `src/components/`**: Preact UI with Header (chain pill, factory address, RPC health/custom-RPC popover, EIP-6963 wallet connect) and three tabs:
  1. **Create App**: template cards + custom composer, title byte counter, module version selector & capability resolver, manifest schema-driven initial config forms (+ Raw JSON toggle), `freezeOnCreate` toggle, WebWorker vanity salt miner + on-chain predicted address verification, and post-spawn success card.
  2. **My Apps**: wallet-scoped `getAppsByCreator(wallet)` (newest-first, paginated if >12), live `appTitle` / `Frozen` / module badges, Open / `w3link.io` / Copy `web3://` / 1-click `.html` download.
  3. **Open by Address**: zero-wallet `0x...` opener + live metadata preview + compact **Official Demos** strip (`featuredApps`).
- **`test/launchpad.test.ts`**: Unit tests verifying ABI round-trips against `viem`, Solady `LibClone` `CREATE2` vectors, `composer.ts` `extraModules` / `createApp` vs `createCustomApp` routing, capability auto-resolution, `html.ts` CSP `sha256` integrity, and `links.ts` across all hosting contexts.

---

### 3. On-Chain Upload CLI (`scripts/publish-launchpad.ts` & `scripts/deploy.ts`)

- **`scripts/publish-launchpad.ts`** (wired to `"publish:launchpad"` in root `package.json`):
  - Mirrors `scripts/publish-module.ts` (`--network`, `--dry-run`, `--force`, `--no-featured`, `--rpc-url`, `--manifest`).
  - Reads `packages/launchpad/dist/app.js.gz` + `dist/app.meta.json` and target deploy manifest; verifies signer matches factory owner.
  - Generates plain UTF-8 `index.html` (`<= 24,575` bytes, 1 chunk), uploads chunks via `uploadChunksToSSTORE2`, calls `factory.setLaunchpadAssets(indexPointers, false, [appAsset])`, and verifies read-back via `request()` and `html()`.
- **`scripts/deploy.ts`**: Optionally calls `publishLaunchpad` as step 7 when `packages/launchpad/dist/app.js.gz` is present (skippable via `--skip-launchpad`).

---

### 4. Companion Gateway Integration (`packages/web-host/src/server.ts`)

- **`GET /`**: When `deployInfo?.factory` has on-chain Launchpad pointers (`getLaunchpadIndexPointers().length > 0`), serves `factory.request([], [])` directly; otherwise falls back to `renderHome(req, res)`.
- **`GET /launchpad/<rest>`**: Proxies directly to `handleErc5219Route(..., "factory", deployInfo.chainId, deployInfo.factory, "launchpad/" + rest, ...)` with gzip negotiation and `immutableCache`.
- **`GET /gateway`**: Serves the existing zero-JS static Companion Gateway page (`renderHome(req, res)`).

---

### 5. E2E Spine & Docs (`scripts/verify-spine.ts`, `ARCHITECTURE.md`)

- **`scripts/verify-spine.ts`**: Add E2E assertions verifying `launchpadIndexGzipped === false`, `/` + `/gateway` + `/factory/...` + `<factory>.factory.31337.localhost` + `factory.html()`, strict CSP `sha256` match, `/launchpad/app-<hash8>.js` SHA-256 & `immutable` header, `factory.request(["launchpad", "app-<hash8>.js"], [])` standalone RPC read, local Solady `LibClone` `CREATE2` parity with on-chain `predictAppAddress`, omission of third-party apps, and `createApp` with `extraModules` `v2` override.
- **`ARCHITECTURE.md`**: Update Milestone 4 tracker once Part 1 ships.

---

## Verification Gate (When Implemented)

```bash
pnpm build                           # Build core, modules, launchpad & typecheck web-host
pnpm test:contracts                  # Foundry unit test suite
pnpm size:contracts                  # EIP-170 & EIP-3860 contract size check
pnpm -r --filter './packages/*' test # Unit tests + tsc --noEmit across all packages
pnpm verify:spine                    # Full E2E Anvil + SSTORE2 + Launchpad + Gateway + CSP + ERC-8244
```

Then dry-run and publish to Base Sepolia:
```bash
pnpm publish:launchpad -- --network base-sepolia --dry-run
pnpm publish:launchpad -- --network base-sepolia
```

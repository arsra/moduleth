# Moduleth

> **Base Sepolia Testnet Preview · Unaudited.** Contracts and modules are under active development and have not undergone a formal security audit. Do not use with mainnet funds.

Maximally on-chain, composable web applications where feature bundles live as **content-addressed `SSTORE2` bytecode chunks**, smart contracts act as dual-mode **ERC-5219 (`web3://`)** and **ERC-8244 (`html()`)** servers with on-chain capability-derived `sha256` CSPs, and spawned app instances run serverless P2P features (**Trystero** + **Automerge 3 CRDT**) alongside optional isolated on-chain state extensions.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the protocol specification, contract design, and milestone tracker, and [docs/milestone-4-launchpad-plan.md](./docs/milestone-4-launchpad-plan.md) for the upcoming on-chain Factory Launchpad UI plan.

---

## Live Base Sepolia Demos

Deployed on **Base Sepolia (`84532`)** — full deployment manifest in [deployments/base-sepolia.json](./deployments/base-sepolia.json):

| Demo App | What's Installed | Live via `w3link.io` | Native `web3://` |
| :--- | :--- | :--- | :--- |
| **Collaborative Workspace** | `core`, `trystero`, `automerge`, `rpc`, `chat`, `docs`, `whiteboard`, `board` | [Open on w3link.io](https://0xad6f61b27ec34e4d15ce92e5c71f820fae5adcb2.84532.w3link.io/) | `web3://0xAD6f61b27eC34e4D15CE92E5C71f820FAE5adCb2:84532/` |
| **Standard P2P Space** | `core`, `trystero`, `chat` | [Open on w3link.io](https://0x1b71771122715416926ff5cc6d9bf0097b4222ca.84532.w3link.io/) | `web3://0x1B71771122715416926ff5cC6d9bf0097B4222CA:84532/` |

### Zero-Gateway Standalone Export (ERC-8244 `html()`)

Fetch a self-bootstrapping HTML file directly from Ethereum RPC—no gateway required—and open it straight from disk:

```bash
cast call --rpc-url https://sepolia.base.org \
  0xAD6f61b27eC34e4D15CE92E5C71f820FAE5adCb2 "html()(string)" \
  | jq -r > workspace.html
```

Or run the local companion gateway pointed at Base Sepolia:

```bash
DEPLOY_MANIFEST=deployments/base-sepolia.json pnpm dev:host
# Open http://127.0.0.1:3000/
```

### Base Sepolia Core Contracts (`chainId: 84532`)

| Contract | Address |
| :--- | :--- |
| `ModuleRegistry` | [`0x310ba3eb0aa2580c6890580db9f3d49d6d76cd46`](https://sepolia.basescan.org/address/0x310ba3eb0aa2580c6890580db9f3d49d6d76cd46) |
| `ModulethFactory` | [`0xc732886cd1f66a17b0ff5092f04f526093664ed4`](https://sepolia.basescan.org/address/0xc732886cd1f66a17b0ff5092f04f526093664ed4) |
| `ModulethRenderer` | [`0xe13fdce695124aa166e4f9ce964e8c15c8caf5d2`](https://sepolia.basescan.org/address/0xe13fdce695124aa166e4f9ce964e8c15c8caf5d2) |
| `ModulethApp` (Impl) | [`0x6483d89453f135965aaa071c048d0be8d80987dd`](https://sepolia.basescan.org/address/0x6483d89453f135965aaa071c048d0be8d80987dd) |
| `BoardExtension` | [`0x91777eed51c16a381e694c69f3808f1e61224e7e`](https://sepolia.basescan.org/address/0x91777eed51c16a381e694c69f3808f1e61224e7e) |
| Safe Singleton Factory (`CREATE2`) | [`0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`](https://sepolia.basescan.org/address/0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7) |

---

## Quickstart (Local Anvil Spine)

Requires **Node.js 22+**, **pnpm 12+**, and **Foundry** (`forge`, `anvil`, `cast`).

```bash
# 1. Install JS workspace dependencies and Foundry contract libraries (forge-std, solady)
pnpm install
forge install --root contracts --no-git foundry-rs/forge-std vectorized/solady

# 2. Compile Solidity contracts and build gzipped ESM/Preact SSTORE2 bundles
forge build --root contracts
pnpm build

# 3. Boot local Anvil, deploy contracts via Safe Singleton Factory, upload SSTORE2 chunks,
#    spawn starter apps, and start the subdomain-isolated ERC-5219 companion gateway:
pnpm dev:spine
```

Then open **http://127.0.0.1:3000/** in your browser and click **Open Isolated Origin** (or export a zero-gateway standalone `ERC-8244 .html` file directly from the contract).

---

## Running Tests & Verification

```bash
# Solidity contract suite (ModuleRegistry, ModulethApp ERC-5219 + gzip, ModulethFactory, BoardExtension)
pnpm test:contracts

# Enforce EIP-170 (<24,576 B runtime) & EIP-3860 (<49,152 B initcode) contract size limits
pnpm size:contracts

# TypeScript unit tests & typechecks (SSTORE2 chunker, EIP-712 zero-RPC verifier, CRDT/chat/board/admin modules)
pnpm -r --filter './packages/*' test

# End-to-end Anvil + SSTORE2 + Subdomain/Path Gateway + CSP + ERC-8244 verification
pnpm verify:spine
```

---

## License

[MIT](./LICENSE)

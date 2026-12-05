import type { EIP1193Provider } from "@moduleth/core";

export interface AddEthereumChainMetadata {
  chainName: string;
  rpcUrls: string[];
  blockExplorerUrls?: string[];
}

export const KNOWN_WALLET_CHAINS: Record<number, AddEthereumChainMetadata> = {
  1: {
    chainName: "Ethereum Mainnet",
    rpcUrls: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"],
    blockExplorerUrls: ["https://etherscan.io"],
  },
  11155111: {
    chainName: "Sepolia",
    rpcUrls: [
      "https://ethereum-sepolia-rpc.publicnode.com",
      "https://sepolia.drpc.org",
    ],
    blockExplorerUrls: ["https://sepolia.etherscan.io"],
  },
  8453: {
    chainName: "Base",
    rpcUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
    blockExplorerUrls: ["https://basescan.org"],
  },
  84532: {
    chainName: "Base Sepolia",
    rpcUrls: [
      "https://sepolia.base.org",
      "https://base-sepolia-rpc.publicnode.com",
    ],
    blockExplorerUrls: ["https://sepolia.basescan.org"],
  },
  31337: {
    chainName: "Anvil Local",
    rpcUrls: ["http://127.0.0.1:8545"],
  },
};

export function isUnrecognizedChainError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: number;
    message?: string;
    data?: { originalError?: { code?: number } };
  };
  if (e.code === 4902 || e.data?.originalError?.code === 4902) {
    return true;
  }
  const msg = (e.message || "").toLowerCase();
  return msg.includes("unrecognized chain") || msg.includes("4902");
}

export async function ensureWalletChain(
  provider: EIP1193Provider,
  targetChainId: number
): Promise<void> {
  const curHex = (await provider.request({ method: "eth_chainId" })) as string;
  if (Number.parseInt(curHex, 16) === targetChainId) return;

  const targetHex = `0x${targetChainId.toString(16)}`;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: targetHex }],
    });
  } catch (err) {
    const meta = KNOWN_WALLET_CHAINS[targetChainId];
    if (!meta || !isUnrecognizedChainError(err)) {
      throw err;
    }
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: targetHex,
          chainName: meta.chainName,
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: meta.rpcUrls,
          ...(meta.blockExplorerUrls?.length
            ? { blockExplorerUrls: meta.blockExplorerUrls }
            : {}),
        },
      ],
    });
  }
}

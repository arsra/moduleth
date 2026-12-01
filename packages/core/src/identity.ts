import type {
  CleanupFn,
  DiscoveredWallet,
  EIP1193Provider,
  IdentityService,
  ModulethBootPayload,
  SignedEnvelope,
  VerifiedSender,
  WalletDelegation,
} from "./types.ts";

const encoder = new TextEncoder();

interface StoredSession {
  publicKeyHex: string;
  privateJwk: JsonWebKey;
  delegation: WalletDelegation | null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function shortAddress(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export async function createIdentityService(
  boot: ModulethBootPayload
): Promise<IdentityService> {
  const storageKey = `moduleth:identity:${boot.chainId}:${boot.appAddress.toLowerCase()}`;
  const listeners = new Set<() => void>();
  const discovered = new Map<string, DiscoveredWallet>();
  let activeProvider: EIP1193Provider | null = null;

  // EIP-6963 multi-wallet discovery (Kohaku, Rabby, MetaMask, Coinbase, etc.)
  if (typeof window !== "undefined") {
    const onAnnounce = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      if (detail?.info?.uuid && detail?.provider) {
        discovered.set(detail.info.uuid, {
          uuid: detail.info.uuid,
          name: detail.info.name || "Wallet",
          icon: detail.info.icon,
          rdns: detail.info.rdns,
          provider: detail.provider as EIP1193Provider,
        });
      }
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  }

  let privateKey: CryptoKey;
  let publicKeyHex: string;
  let delegation: WalletDelegation | null = null;

  const rawSaved =
    typeof localStorage !== "undefined" ? localStorage.getItem(storageKey) : null;

  if (rawSaved) {
    try {
      const parsed = JSON.parse(rawSaved) as StoredSession;
      privateKey = await crypto.subtle.importKey(
        "jwk",
        parsed.privateJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign"]
      );
      publicKeyHex = parsed.publicKeyHex;
      if (
        parsed.delegation &&
        parsed.delegation.expiresAt > Math.floor(Date.now() / 1000)
      ) {
        delegation = parsed.delegation;
      }
    } catch {
      const fresh = await generateFreshSession();
      privateKey = fresh.privateKey;
      publicKeyHex = fresh.publicKeyHex;
    }
  } else {
    const fresh = await generateFreshSession();
    privateKey = fresh.privateKey;
    publicKeyHex = fresh.publicKeyHex;
  }

  await persist();

  async function generateFreshSession() {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    );
    const rawPub = new Uint8Array(
      await crypto.subtle.exportKey("raw", pair.publicKey)
    );
    return {
      privateKey: pair.privateKey,
      publicKeyHex: bytesToHex(rawPub),
    };
  }

  async function persist() {
    if (typeof localStorage === "undefined") return;
    const privateJwk = await crypto.subtle.exportKey("jwk", privateKey);
    const record: StoredSession = { publicKeyHex, privateJwk, delegation };
    localStorage.setItem(storageKey, JSON.stringify(record));
  }

  function notify() {
    for (const fn of listeners) fn();
  }

  const sessionId = `guest:${publicKeyHex.slice(4, 10)}`;

  function getWallets(): DiscoveredWallet[] {
    const list = Array.from(discovered.values());
    if (
      list.length === 0 &&
      typeof window !== "undefined" &&
      (window as unknown as { ethereum?: EIP1193Provider }).ethereum
    ) {
      list.push({
        uuid: "injected-default",
        name: "Browser Wallet",
        provider: (window as unknown as { ethereum: EIP1193Provider }).ethereum,
      });
    }
    return list;
  }

  return {
    get sessionId() {
      return sessionId;
    },
    get sessionPubKey() {
      return publicKeyHex;
    },
    get delegation() {
      return delegation;
    },
    get activeProvider() {
      return activeProvider ?? getWallets()[0]?.provider ?? null;
    },
    getDisplayName() {
      return delegation ? shortAddress(delegation.wallet) : sessionId;
    },
    discoverWallets: getWallets,
    async linkWallet(preferred?: DiscoveredWallet): Promise<WalletDelegation> {
      const target = preferred ?? getWallets()[0];
      if (!target) {
        throw new Error("No Ethereum wallet detected (EIP-6963 or window.ethereum)");
      }
      activeProvider = target.provider;
      const accounts = (await target.provider.request({
        method: "eth_requestAccounts",
      })) as string[];
      const wallet = accounts?.[0];
      if (!wallet) throw new Error("No account returned by wallet");

      const nowSec = Math.floor(Date.now() / 1000);
      const expiresAt = nowSec + 7 * 24 * 3600; // 7-day session delegation

      const ethCrypto = await import("@moduleth/eth-crypto");
      const msg = {
        app: boot.appAddress,
        wallet,
        sessionPubKey: publicKeyHex,
        issuedAt: nowSec,
        expiresAt,
      };
      const typedData = ethCrypto.buildDelegationTypedData(boot.chainId, msg);
      // JSON.stringify needs BigInt serialized cleanly for eth_signTypedData_v4
      const serialized = JSON.stringify(typedData, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v
      );

      const eip712Sig = (await target.provider.request({
        method: "eth_signTypedData_v4",
        params: [wallet, serialized],
      })) as string;

      delegation = { wallet, issuedAt: nowSec, expiresAt, eip712Sig };
      await persist();
      notify();
      return delegation;
    },
    unlinkWallet() {
      delegation = null;
      void persist();
      notify();
    },
    onChange(listener: () => void): CleanupFn {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async signEnvelope<T>(payload: T): Promise<SignedEnvelope<T>> {
      const timestamp = Date.now();
      const canonical = JSON.stringify({
        app: boot.appAddress.toLowerCase(),
        timestamp,
        payload,
      });
      const sigBuf = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        privateKey,
        encoder.encode(canonical)
      );
      return {
        app: boot.appAddress,
        timestamp,
        payload,
        sessionPubKey: publicKeyHex,
        signature: bytesToHex(new Uint8Array(sigBuf)),
        ...(delegation ? { delegation } : {}),
      };
    },
    async verifyEnvelope<T>(envelope: SignedEnvelope<T>): Promise<VerifiedSender> {
      const fallbackId = `guest:${(envelope.sessionPubKey || "").slice(4, 10)}`;
      try {
        if (
          !envelope ||
          envelope.app.toLowerCase() !== boot.appAddress.toLowerCase()
        ) {
          return { valid: false, sessionId: fallbackId, displayName: "invalid" };
        }
        const pubKey = await crypto.subtle.importKey(
          "raw",
          hexToBytes(envelope.sessionPubKey) as BufferSource,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"]
        );
        const canonical = JSON.stringify({
          app: boot.appAddress.toLowerCase(),
          timestamp: envelope.timestamp,
          payload: envelope.payload,
        });
        const sigValid = await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          pubKey,
          hexToBytes(envelope.signature) as BufferSource,
          encoder.encode(canonical)
        );
        if (!sigValid) {
          return { valid: false, sessionId: fallbackId, displayName: "invalid" };
        }

        if (envelope.delegation) {
          const d = envelope.delegation;
          const envSec = Math.floor(envelope.timestamp / 1000);
          if (envSec <= d.expiresAt + 60) {
            const ethCrypto = await import("@moduleth/eth-crypto");
            const recovered = ethCrypto.recoverSessionDelegationSigner(
              boot.chainId,
              {
                app: boot.appAddress,
                wallet: d.wallet,
                sessionPubKey: envelope.sessionPubKey,
                issuedAt: d.issuedAt,
                expiresAt: d.expiresAt,
              },
              d.eip712Sig
            );
            if (recovered === d.wallet.toLowerCase()) {
              return {
                valid: true,
                sessionId: fallbackId,
                verifiedWallet: d.wallet,
                displayName: shortAddress(d.wallet),
              };
            }
          }
        }

        return {
          valid: true,
          sessionId: fallbackId,
          displayName: fallbackId,
        };
      } catch {
        return { valid: false, sessionId: fallbackId, displayName: "invalid" };
      }
    },
  };
}

export type CleanupFn = () => void;

export interface BootModuleEntry {
  moduleId: string;
  name: string;
  version: number;
  kind: "kernel" | "service" | "tab";
  label: string;
  entry: string;
  official: boolean;
  extension: string;
  configJson: string;
}

export interface ModulethBootPayload {
  chainId: number;
  appAddress: string;
  registryAddress: string;
  fileStoreAddress: string;
  appTitle: string;
  owner: string;
  frozen: boolean;
  adminEntry?: string;
  modules: BootModuleEntry[];
}

export interface WalletDelegation {
  wallet: string;
  issuedAt: number;
  expiresAt: number;
  eip712Sig: string;
}

export interface SignedEnvelope<T = unknown> {
  app: string;
  timestamp: number;
  payload: T;
  sessionPubKey: string;
  signature: string;
  delegation?: WalletDelegation;
}

export interface VerifiedSender {
  valid: boolean;
  sessionId: string;
  verifiedWallet?: string;
  displayName: string;
}

export interface EIP1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface DiscoveredWallet {
  uuid: string;
  name: string;
  icon?: string;
  rdns?: string;
  provider: EIP1193Provider;
}

export interface IdentityService {
  readonly sessionId: string;
  readonly sessionPubKey: string;
  readonly delegation: WalletDelegation | null;
  readonly activeProvider: EIP1193Provider | null;
  getDisplayName(): string;
  discoverWallets(): DiscoveredWallet[];
  linkWallet(
    preferred?: DiscoveredWallet,
    opts?: { signal?: AbortSignal; onPendingExtension?: () => void }
  ): Promise<WalletDelegation>;
  unlinkWallet(): void;
  onChange(listener: () => void): CleanupFn;
  signEnvelope<T>(payload: T): Promise<SignedEnvelope<T>>;
  verifyEnvelope<T>(envelope: SignedEnvelope<T>): Promise<VerifiedSender>;
}

export interface ServiceContainer {
  provide<T>(capability: string, instance: T): void;
  use<T>(capability: string): T | undefined;
  waitFor<T>(capability: string, timeoutMs?: number): Promise<T>;
  subscribe<T>(capability: string, cb: (instance: T) => void): CleanupFn;
}

export interface AppContext<TConfig = Record<string, unknown>> {
  readonly boot: ModulethBootPayload;
  readonly module: BootModuleEntry;
  readonly config: TConfig;
  readonly services: ServiceContainer;
  readonly identity: IdentityService;
}

export interface ModuleDefinition<TConfig = Record<string, unknown>> {
  id: string;
  setup?: (ctx: AppContext<TConfig>) => Promise<void> | void;
  slots?: {
    header?: (el: HTMLElement, ctx: AppContext<TConfig>) => CleanupFn | void;
    tab?: {
      label?: string;
      mount: (el: HTMLElement, ctx: AppContext<TConfig>) => CleanupFn | void;
    };
    drawer?: (
      el: HTMLElement,
      ctx: AppContext<TConfig>,
      onClose: () => void
    ) => CleanupFn | void;
  };
}

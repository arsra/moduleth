import type { CleanupFn } from "@moduleth/core";
import type { DataPayload, Room } from "trystero";

export interface TurnServerItem {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TrysteroConfig {
  /** Owner-configured Nostr signaling relay URLs (wss:// or ws://) */
  relays?: string[];
  /** Optional HTTPS endpoint returning short-lived TURN credentials ({ iceServers } or TurnServerItem) */
  turnCredentialsUrl?: string;
  /** Optional static public TURN servers configured on-chain */
  turnServers?: TurnServerItem[];
  /** Default WebRTC iceTransportPolicy="relay" IP-privacy toggle when TURN is configured */
  defaultRelayOnly?: boolean;
}

export interface TrysteroLocalSettings {
  /** Per-user localStorage Nostr relay overrides (wss:// or ws://) */
  customRelays: string[];
  /** Per-user localStorage BYO TURN servers (never sent on-chain) */
  turnServers: TurnServerItem[];
  /** Optional per-user TURN credentials endpoint override */
  turnCredentialsUrl?: string;
  /** Strict WebRTC relay-only mode (iceTransportPolicy: "relay") to hide host/STUN IPs from peers */
  relayOnly?: boolean;
  /** Per-origin user opt-in to auto-connect on future visits without showing the gate */
  autoConnect?: boolean;
}

export type RelaySource = "local" | "on-chain" | "default";

export interface TransportStatus {
  state: "gated" | "connecting" | "ready" | "reconnecting" | "error";
  roomId: string;
  selfPeerId: string;
  peerIds: string[];
  relays: string[];
  openRelayCount: number;
  relaySource: RelaySource;
  relayOnly: boolean;
  hasTurn: boolean;
  turnSourceSummary: string;
  lastError?: string;
}

export interface TransportChannel<T extends DataPayload = DataPayload> {
  readonly name: string;
  send(data: T, targetPeers?: string | string[]): Promise<void>;
  onReceive(handler: (data: T, peerId: string) => void): CleanupFn;
}

export interface TransportService {
  readonly roomId: string;
  getSelfPeerId(): string;
  getPeers(): string[];
  getStatus(): TransportStatus;
  getRoom(): Room | null;
  getLocalSettings(): TrysteroLocalSettings;
  updateLocalSettings(
    next: Partial<TrysteroLocalSettings>,
    opts?: { connect?: boolean }
  ): Promise<void>;
  resetLocalSettings(): Promise<void>;
  enterRoom(): Promise<void>;
  leaveRoom(): Promise<void>;
  openGateModal(): void;
  reconnect(): Promise<void>;
  onStatusChange(cb: (status: TransportStatus) => void): CleanupFn;
  onPeerJoin(cb: (peerId: string) => void): CleanupFn;
  onPeerLeave(cb: (peerId: string) => void): CleanupFn;
  createChannel<T extends DataPayload = DataPayload>(name: string): TransportChannel<T>;
}

export interface ConfigPropertySchema {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  title?: string;
  description?: string;
  enum?: Array<string | number | boolean>;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: { type?: string };
}

export interface ModuleManifest {
  id: string;
  version: number;
  label: string;
  description?: string;
  configSchema?: {
    type: "object";
    properties?: Record<string, ConfigPropertySchema>;
    required?: string[];
  };
}

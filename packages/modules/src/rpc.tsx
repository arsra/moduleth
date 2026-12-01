import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AppContext, ModuleDefinition } from "@moduleth/core";
import { createRpcService } from "./rpc-pool.ts";
import type { RpcConfig, RpcService, RpcStatus } from "./types.ts";

function shortHost(urlStr: string | null): string {
  if (!urlStr) return "Auto";
  try {
    const u = new URL(urlStr);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return urlStr.slice(0, 24);
  }
}

function RpcHeaderWidget({ rpc }: { rpc: RpcService }) {
  const [status, setStatus] = useState<RpcStatus>(() => rpc.getStatus());
  const [open, setOpen] = useState(false);
  const [urlInput, setUrlInput] = useState(() => rpc.getStatus().customRpcUrl);
  const [strictOnly, setStrictOnly] = useState(
    () => rpc.getStatus().strictCustomOnly
  );
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => rpc.onStatusChange(setStatus), [rpc]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function handleSave() {
    setBusy(true);
    setFormErr(null);
    try {
      await rpc.setCustomRpc(urlInput, strictOnly);
      setOpen(false);
    } catch (err) {
      setFormErr((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleReset() {
    setBusy(true);
    setFormErr(null);
    try {
      await rpc.clearCustomRpc();
      setUrlInput("");
      setStrictOnly(false);
    } finally {
      setBusy(false);
    }
  }

  const dotColor = status.lastError
    ? "#ff6b6b"
    : status.healthy
    ? "#4ade80"
    : "#60a5fa";

  const label =
    status.source === "local"
      ? `RPC · Custom`
      : status.activeEndpoint
      ? `RPC · ${shortHost(status.activeEndpoint)}`
      : `RPC · Pool (${status.endpoints.length})`;

  const inputStyle = {
    width: "100%",
    boxSizing: "border-box" as const,
    padding: "0.38rem 0.55rem",
    borderRadius: "0.4rem",
    border: "1px solid var(--border)",
    background: "var(--bg)",
    color: "var(--text)",
    font: "inherit",
    fontSize: "0.78rem",
  };

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        class="mth-btn"
        onClick={() => {
          const cur = rpc.getStatus();
          setUrlInput(cur.customRpcUrl);
          setStrictOnly(cur.strictCustomOnly);
          setFormErr(null);
          setOpen((v) => !v);
        }}
        title={
          status.activeEndpoint
            ? `Active JSON-RPC: ${status.activeEndpoint}${
                status.latencyMs !== undefined ? ` (${status.latencyMs}ms)` : ""
              }`
            : "Configure JSON-RPC failover or custom local RPC endpoint"
        }
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "0.38rem",
          fontSize: "0.75rem",
          padding: "0.28rem 0.58rem",
        }}
      >
        <span
          style={{
            width: "0.45rem",
            height: "0.45rem",
            borderRadius: "999px",
            background: dotColor,
            display: "inline-block",
          }}
        />
        <span>{label}</span>
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            right: 0,
            top: "calc(100% + 0.45rem)",
            width: "min(360px, 92vw)",
            background: "var(--panel)",
            border: "1px solid var(--border)",
            borderRadius: "0.6rem",
            boxShadow: "0 14px 36px rgba(0,0,0,0.45)",
            padding: "0.85rem",
            zIndex: 60,
            fontSize: "0.76rem",
            display: "grid",
            gap: "0.65rem",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <strong>JSON-RPC Read Pool (Chain #{status.chainId})</strong>
            {status.latencyMs !== undefined && (
              <span style={{ color: "var(--muted)", fontSize: "0.7rem" }}>
                {status.latencyMs}ms
              </span>
            )}
          </div>

          <div
            style={{
              padding: "0.48rem 0.6rem",
              borderRadius: "0.42rem",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              fontSize: "0.72rem",
              color: "var(--muted)",
              wordBreak: "break-all",
            }}
          >
            <div>
              <strong>Active:</strong>{" "}
              <code>{status.activeEndpoint || "Standby (round-robin pool)"}</code>
            </div>
            <div style={{ marginTop: "0.2rem" }}>
              <strong>Failover Pool:</strong> {status.endpoints.length}{" "}
              {status.endpoints.length === 1 ? "endpoint" : "endpoints"} (
              {status.source})
            </div>
          </div>

          {(formErr || status.lastError) && (
            <div
              style={{
                padding: "0.45rem 0.6rem",
                borderRadius: "0.4rem",
                border: "1px solid rgba(255,95,95,0.4)",
                background: "rgba(255,95,95,0.08)",
                color: "#ff9b9b",
                fontSize: "0.72rem",
              }}
            >
              {formErr || status.lastError}
            </div>
          )}

          <div>
            <label
              style={{
                display: "block",
                fontWeight: 600,
                marginBottom: "0.25rem",
              }}
            >
              Custom JSON-RPC Override (Stored in Browser)
            </label>
            <input
              type="text"
              value={urlInput}
              onInput={(e) => setUrlInput((e.target as HTMLInputElement).value)}
              placeholder="https://... or http://127.0.0.1:8545"
              style={inputStyle}
            />
          </div>

          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "0.45rem",
              cursor: "pointer",
              fontSize: "0.73rem",
            }}
          >
            <input
              type="checkbox"
              checked={strictOnly}
              onChange={(e) =>
                setStrictOnly((e.target as HTMLInputElement).checked)
              }
              style={{ marginTop: "0.14rem" }}
            />
            <span>
              <strong>Strict Custom RPC Only</strong> — never fall back to public
              RPC endpoints if your custom node is unreachable.
            </span>
          </label>

          <div style={{ display: "flex", gap: "0.45rem", justifyContent: "flex-end" }}>
            <button
              type="button"
              class="mth-btn"
              disabled={busy}
              onClick={() => void handleReset()}
            >
              Use Public Pool
            </button>
            <button
              type="button"
              class="mth-btn pri"
              disabled={busy}
              onClick={() => void handleSave()}
            >
              {busy ? "Testing…" : "Test & Save"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

let activeRpcService: RpcService | null = null;

const rpcModule: ModuleDefinition<RpcConfig> = {
  id: "official/rpc",
  async setup(ctx: AppContext<RpcConfig>) {
    if (!activeRpcService) {
      activeRpcService = createRpcService({
        chainId: ctx.boot.chainId,
        config: ctx.config,
      });
      ctx.services.provide("rpc", activeRpcService);
      void activeRpcService.probe();
    }
  },
  slots: {
    header(el, ctx) {
      if (ctx.config.showHeaderWidget === false || !activeRpcService) return;
      render(<RpcHeaderWidget rpc={activeRpcService} />, el);
      return () => render(null, el);
    },
  },
};

export default rpcModule;

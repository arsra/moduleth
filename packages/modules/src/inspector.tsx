import { render } from "preact";
import { useState } from "preact/hooks";
import type {
  AppContext,
  ModuleDefinition,
  SignedEnvelope,
  VerifiedSender,
} from "@moduleth/core";

interface InspectorConfig {
  welcomeNote?: string;
  showImportmap?: boolean;
}

function InspectorView({ ctx }: { ctx: AppContext<InspectorConfig> }) {
  const [message, setMessage] = useState("Hello from SSTORE2 bytecode!");
  const [lastEnvelope, setLastEnvelope] = useState<{
    env: SignedEnvelope<{ text: string }>;
    verified: VerifiedSender;
  } | null>(null);
  const [, forceTick] = useState(0);

  ctx.identity.onChange(() => forceTick((n) => n + 1));

  const importmapText =
    document.querySelector('script[type="importmap"]')?.textContent || "{}";

  async function handleSignTest() {
    const env = await ctx.identity.signEnvelope({ text: message });
    const verified = await ctx.identity.verifyEnvelope(env);
    setLastEnvelope({ env, verified });
  }

  const cardStyle = {
    background: "var(--panel)",
    border: "1px solid var(--border)",
    borderRadius: "0.65rem",
    padding: "1rem 1.15rem",
    marginBottom: "1rem",
  };

  return (
    <div style={{ maxWidth: "880px", margin: "0 auto", padding: "1.25rem" }}>
      <div style={cardStyle}>
        <h2 style={{ margin: "0 0 0.4rem", fontSize: "1.08rem" }}>
          Milestone 1 Spine Inspector
        </h2>
        <p style={{ margin: 0, color: "var(--muted)", fontSize: "0.88rem" }}>
          {ctx.config.welcomeNote ||
            "This Preact UI module and its shared Preact vendor runtime were lazy-loaded directly from SSTORE2 contract bytecode chunks via ERC-5219 + ERC-7618 gzip."}
        </p>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          gap: "1rem",
          marginBottom: "1rem",
        }}
      >
        <div style={{ ...cardStyle, marginBottom: 0 }}>
          <div style={{ fontSize: "0.75rem", color: "var(--muted)" }}>
            App Contract
          </div>
          <code style={{ fontSize: "0.8rem", wordBreak: "break-all" }}>
            {ctx.boot.appAddress}
          </code>
          <div
            style={{
              fontSize: "0.75rem",
              color: "var(--muted)",
              marginTop: "0.65rem",
            }}
          >
            ModuleRegistry
          </div>
          <code style={{ fontSize: "0.8rem", wordBreak: "break-all" }}>
            {ctx.boot.registryAddress}
          </code>
        </div>

        <div style={{ ...cardStyle, marginBottom: 0 }}>
          <div style={{ fontSize: "0.75rem", color: "var(--muted)" }}>
            Active Module Config (from Contract)
          </div>
          <pre
            style={{
              margin: "0.4rem 0 0",
              fontSize: "0.78rem",
              overflow: "auto",
              color: "#8fb2ff",
            }}
          >
            {JSON.stringify(ctx.config, null, 2)}
          </pre>
        </div>
      </div>

      <div style={cardStyle}>
        <h3 style={{ margin: "0 0 0.5rem", fontSize: "0.95rem" }}>
          Zero-RPC Session &amp; EIP-712 Wallet Signing Test
        </h3>
        <p style={{ margin: "0 0 0.75rem", color: "var(--muted)", fontSize: "0.83rem" }}>
          Current identity: <strong>{ctx.identity.getDisplayName()}</strong>{" "}
          (EIP-6963 wallets detected: {ctx.identity.discoverWallets().length})
        </p>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <input
            value={message}
            onInput={(e) => setMessage((e.target as HTMLInputElement).value)}
            style={{
              flex: 1,
              minWidth: "200px",
              padding: "0.42rem 0.65rem",
              borderRadius: "0.45rem",
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text)",
              font: "inherit",
              fontSize: "0.85rem",
            }}
          />
          <button class="mth-btn pri" onClick={handleSignTest}>
            Sign &amp; Verify Locally (0 RPC)
          </button>
        </div>
        {lastEnvelope && (
          <pre
            style={{
              marginTop: "0.75rem",
              padding: "0.75rem",
              borderRadius: "0.45rem",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              fontSize: "0.75rem",
              overflow: "auto",
            }}
          >
            {JSON.stringify(lastEnvelope, null, 2)}
          </pre>
        )}
      </div>

      {ctx.config.showImportmap !== false && (
        <div style={cardStyle}>
          <h3 style={{ margin: "0 0 0.5rem", fontSize: "0.95rem" }}>
            Contract-Generated ES Importmap
          </h3>
          <pre
            style={{
              margin: 0,
              padding: "0.75rem",
              borderRadius: "0.45rem",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              fontSize: "0.76rem",
              overflow: "auto",
            }}
          >
            {JSON.stringify(JSON.parse(importmapText), null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

const inspectorModule: ModuleDefinition<InspectorConfig> = {
  id: "official/inspector",
  slots: {
    tab: {
      label: "Inspector",
      mount(el, ctx) {
        render(<InspectorView ctx={ctx} />, el);
        return () => render(null, el);
      },
    },
  },
};

export default inspectorModule;

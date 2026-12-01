import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  shortAddress,
  type AppContext,
  type EIP1193Provider,
  type ModuleDefinition,
} from "@moduleth/core";
import {
  decodeModuleSummariesResult,
  decodeModuleVersionMetadata,
  decodeStringResult,
  deriveExtensionCalldata,
  encodeFreeze,
  encodeGetModuleSummaries,
  encodeGetModuleVersion,
  encodeReadFile,
  encodeRenounceAndFreeze,
  encodeSetModuleConfig,
  encodeSetModules,
  encodeSetTitle,
  encodeValidateComposition,
  type ModuleConfigWriteInput,
  type ModuleRefInput,
  type RegistryModuleSummary,
} from "./admin-abi.ts";
import type { ConfigPropertySchema, ModuleManifest } from "./types.ts";

const ADMIN_SLUG = "official/admin";

interface StagedModuleItem {
  moduleId: string;
  name: string;
  label: string;
  kind: "kernel" | "service" | "tab";
  version: number;
  latestVersion: number;
  official: boolean;
  configJson: string;
  isNew?: boolean;
}

function resolveOwnerProvider(ctx: AppContext): EIP1193Provider | null {
  if (ctx.identity.activeProvider) return ctx.identity.activeProvider;
  const wallets = ctx.identity.discoverWallets();
  return wallets[0]?.provider || null;
}

async function ensureChain(
  provider: EIP1193Provider,
  targetChainId: number
): Promise<void> {
  const currentHex = (await provider.request({
    method: "eth_chainId",
  })) as string;
  const currentId = Number.parseInt(currentHex, 16);
  if (currentId === targetChainId) return;

  const targetHex = `0x${targetChainId.toString(16)}`;
  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: targetHex }],
  });
}

async function ethCall(
  provider: EIP1193Provider,
  chainId: number,
  to: string,
  data: string
): Promise<string> {
  await ensureChain(provider, chainId);
  const res = (await provider.request({
    method: "eth_call",
    params: [{ to, data }, "latest"],
  })) as string;
  return res;
}

async function sendOwnerTx(
  provider: EIP1193Provider,
  chainId: number,
  from: string,
  to: string,
  data: string
): Promise<string> {
  await ensureChain(provider, chainId);
  const txHash = (await provider.request({
    method: "eth_sendTransaction",
    params: [{ from, to, data }],
  })) as string;

  // Poll receipt up to ~45s
  for (let i = 0; i < 60; i++) {
    const receipt = (await provider
      .request({
        method: "eth_getTransactionReceipt",
        params: [txHash],
      })
      .catch(() => null)) as { status?: string } | null;
    if (receipt && receipt.status) {
      if (receipt.status === "0x0" || receipt.status === "0x00") {
        throw new Error(`Transaction reverted (${txHash.slice(0, 12)}…)`);
      }
      return txHash;
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return txHash;
}

async function fetchModuleManifest(
  ctx: AppContext,
  provider: EIP1193Provider | null,
  moduleId: string,
  name: string,
  version: number,
  isCurrentlyInstalled: boolean
): Promise<ModuleManifest | null> {
  // 1. Try relative ERC-5219 `/manifests/<namespace>/<slug>.json` route first when installed
  if (isCurrentlyInstalled && typeof fetch !== "undefined") {
    try {
      const res = await fetch(`./manifests/${name}.json`);
      if (res.ok) {
        const json = (await res.json()) as ModuleManifest;
        if (json && typeof json === "object") return json;
      }
    } catch {}
  }

  // 2. Fallback to ModuleRegistry.getModuleVersion -> FileStore.readFile(manifestEthfsFile)
  if (!provider) return null;
  try {
    const verHex = await ethCall(
      provider,
      ctx.boot.chainId,
      ctx.boot.registryAddress,
      encodeGetModuleVersion(moduleId, version)
    );
    const meta = decodeModuleVersionMetadata(verHex);
    if (!meta.manifestEthfsFile) return null;

    const rawFileHex = await ethCall(
      provider,
      ctx.boot.chainId,
      ctx.boot.fileStoreAddress,
      encodeReadFile(meta.manifestEthfsFile)
    );
    const rawJson = decodeStringResult(rawFileHex);
    return JSON.parse(rawJson) as ModuleManifest;
  } catch {
    return null;
  }
}

function SchemaConfigFields({
  schemaProps,
  jsonText,
  onJsonChange,
}: {
  schemaProps: Record<string, ConfigPropertySchema>;
  jsonText: string;
  onJsonChange: (nextJson: string) => void;
}) {
  let parsedObj: Record<string, unknown> = {};
  let validJson = true;
  try {
    const p = JSON.parse(jsonText || "{}");
    if (p && typeof p === "object" && !Array.isArray(p)) {
      parsedObj = p as Record<string, unknown>;
    } else {
      validJson = false;
    }
  } catch {
    validJson = false;
  }

  if (!validJson) return null;

  function setField(key: string, val: unknown) {
    const next = { ...parsedObj };
    if (val === undefined) {
      delete next[key];
    } else {
      next[key] = val;
    }
    onJsonChange(JSON.stringify(next, null, 2));
  }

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
    <div
      style={{
        display: "grid",
        gap: "0.55rem",
        marginBottom: "0.6rem",
        padding: "0.6rem",
        borderRadius: "0.45rem",
        background: "rgba(255,255,255,0.02)",
        border: "1px solid var(--border)",
      }}
    >
      <div style={{ fontSize: "0.7rem", color: "var(--muted)", fontWeight: 600 }}>
        Manifest Schema Options
      </div>
      {Object.entries(schemaProps).map(([key, prop]) => {
        const curVal = parsedObj[key] ?? prop.default;

        if (Array.isArray(prop.enum) && prop.enum.length > 0) {
          return (
            <div key={key}>
              <label
                style={{
                  display: "block",
                  fontSize: "0.74rem",
                  marginBottom: "0.2rem",
                }}
              >
                <strong>{prop.title || key}</strong>
              </label>
              <select
                value={String(curVal ?? prop.enum[0])}
                onChange={(e) =>
                  setField(key, (e.target as HTMLSelectElement).value)
                }
                style={inputStyle}
              >
                {prop.enum.map((opt) => (
                  <option key={String(opt)} value={String(opt)}>
                    {String(opt)}
                  </option>
                ))}
              </select>
              {prop.description && (
                <div
                  style={{
                    fontSize: "0.69rem",
                    color: "var(--muted)",
                    marginTop: "0.18rem",
                  }}
                >
                  {prop.description}
                </div>
              )}
            </div>
          );
        }

        if (prop.type === "boolean") {
          return (
            <label
              key={key}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "0.45rem",
                fontSize: "0.75rem",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={Boolean(curVal)}
                onChange={(e) =>
                  setField(key, (e.target as HTMLInputElement).checked)
                }
                style={{ marginTop: "0.15rem" }}
              />
              <div>
                <strong>{prop.title || key}</strong>
                {prop.description && (
                  <div style={{ fontSize: "0.69rem", color: "var(--muted)" }}>
                    {prop.description}
                  </div>
                )}
              </div>
            </label>
          );
        }

        if (prop.type === "number" || prop.type === "integer") {
          return (
            <div key={key}>
              <label
                style={{
                  display: "block",
                  fontSize: "0.74rem",
                  marginBottom: "0.2rem",
                }}
              >
                <strong>{prop.title || key}</strong>
              </label>
              <input
                type="number"
                min={prop.minimum}
                max={prop.maximum}
                value={typeof curVal === "number" ? curVal : ""}
                onInput={(e) => {
                  const raw = (e.target as HTMLInputElement).value;
                  setField(key, raw === "" ? undefined : Number(raw));
                }}
                style={inputStyle}
              />
              {prop.description && (
                <div
                  style={{
                    fontSize: "0.69rem",
                    color: "var(--muted)",
                    marginTop: "0.18rem",
                  }}
                >
                  {prop.description}
                </div>
              )}
            </div>
          );
        }

        if (prop.type === "array" && prop.items?.type === "string") {
          const arrVal = Array.isArray(curVal) ? curVal.join("\n") : "";
          return (
            <div key={key}>
              <label
                style={{
                  display: "block",
                  fontSize: "0.74rem",
                  marginBottom: "0.2rem",
                }}
              >
                <strong>{prop.title || key}</strong>
              </label>
              <textarea
                rows={2}
                value={arrVal}
                onInput={(e) => {
                  const lines = (e.target as HTMLTextAreaElement).value
                    .split(/[\n,]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  setField(key, lines);
                }}
                placeholder="One item per line"
                style={{ ...inputStyle, resize: "vertical" }}
              />
              {prop.description && (
                <div
                  style={{
                    fontSize: "0.69rem",
                    color: "var(--muted)",
                    marginTop: "0.18rem",
                  }}
                >
                  {prop.description}
                </div>
              )}
            </div>
          );
        }

        return (
          <div key={key}>
            <label
              style={{
                display: "block",
                fontSize: "0.74rem",
                marginBottom: "0.2rem",
              }}
            >
              <strong>{prop.title || key}</strong>
            </label>
            <input
              type="text"
              value={typeof curVal === "string" ? curVal : ""}
              onInput={(e) =>
                setField(key, (e.target as HTMLInputElement).value)
              }
              style={inputStyle}
            />
            {prop.description && (
              <div
                style={{
                  fontSize: "0.69rem",
                  color: "var(--muted)",
                  marginTop: "0.18rem",
                }}
              >
                {prop.description}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function AdminDrawerView({
  ctx,
  onClose,
}: {
  ctx: AppContext;
  onClose: () => void;
}) {
  const [section, setSection] = useState<"configs" | "modules" | "freeze">(
    "configs"
  );
  const [titleInput, setTitleInput] = useState(ctx.boot.appTitle);
  const [selectedConfigModId, setSelectedConfigModId] = useState<string>(() => {
    const firstNonKernel = ctx.boot.modules.find((m) => m.kind !== "kernel");
    return firstNonKernel?.moduleId || ctx.boot.modules[0]?.moduleId || "";
  });
  const [configDrafts, setConfigDrafts] = useState<Record<string, string>>(
    () => {
      const map: Record<string, string> = {};
      for (const m of ctx.boot.modules) {
        try {
          map[m.moduleId] = m.configJson
            ? JSON.stringify(JSON.parse(m.configJson), null, 2)
            : "{}";
        } catch {
          map[m.moduleId] = m.configJson || "{}";
        }
      }
      return map;
    }
  );
  const [extDataDrafts, setExtDataDrafts] = useState<Record<string, string>>(
    {}
  );
  const [manifests, setManifests] = useState<
    Record<string, ModuleManifest | null>
  >({});

  const [catalog, setCatalog] = useState<RegistryModuleSummary[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [staged, setStaged] = useState<StagedModuleItem[]>(() =>
    ctx.boot.modules.map((m) => ({
      moduleId: m.moduleId,
      name: m.name,
      label: m.label,
      kind: m.kind,
      version: m.version,
      latestVersion: m.version,
      official: m.official,
      configJson: m.configJson || "{}",
    }))
  );
  const [compositionError, setCompositionError] = useState<string | null>(null);

  const [confirmFreeze, setConfirmFreeze] = useState(false);
  const [txBusy, setTxBusy] = useState<string | null>(null);
  const [txError, setTxError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState<string | null>(null);

  const provider = resolveOwnerProvider(ctx);
  const ownerAddr = ctx.identity.delegation?.wallet || ctx.boot.owner;

  // Load ModuleRegistry catalog on mount
  useEffect(() => {
    if (!provider) return;
    let cancelled = false;
    setLoadingCatalog(true);
    void ethCall(
      provider,
      ctx.boot.chainId,
      ctx.boot.registryAddress,
      encodeGetModuleSummaries(0, 100)
    )
      .then((hex) => {
        if (cancelled) return;
        const summaries = decodeModuleSummariesResult(hex);
        setCatalog(summaries);
        const byId = new Map(
          summaries.map((s) => [s.moduleId.toLowerCase(), s])
        );
        setStaged((prev) =>
          prev.map((item) => {
            const found = byId.get(item.moduleId.toLowerCase());
            return found
              ? { ...item, latestVersion: found.latestVersion }
              : item;
          })
        );
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingCatalog(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ctx, provider]);

  // Load manifest schema for selected active module
  useEffect(() => {
    if (!selectedConfigModId || manifests[selectedConfigModId] !== undefined) {
      return;
    }
    const modEntry = ctx.boot.modules.find(
      (m) => m.moduleId === selectedConfigModId
    );
    if (!modEntry) return;
    let cancelled = false;
    void fetchModuleManifest(
      ctx,
      provider,
      modEntry.moduleId,
      modEntry.name,
      modEntry.version,
      true
    ).then((manifest) => {
      if (!cancelled) {
        setManifests((prev) => ({ ...prev, [selectedConfigModId]: manifest }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedConfigModId, ctx, provider, manifests]);

  // Validate staged module composition against on-chain capability graph
  useEffect(() => {
    if (!provider || staged.length === 0) return;
    let cancelled = false;
    const refs: ModuleRefInput[] = staged.map((m) => ({
      moduleId: m.moduleId,
      version: m.version,
    }));
    void ethCall(
      provider,
      ctx.boot.chainId,
      ctx.boot.registryAddress,
      encodeValidateComposition(refs)
    )
      .then(() => {
        if (!cancelled) setCompositionError(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setCompositionError(
            `Invalid module composition (missing required capability or kernel): ${
              (err as Error).message
            }`
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [staged, provider, ctx]);

  async function executeTx(label: string, calldata: string) {
    if (!provider) {
      setTxError("No EIP-1193 wallet provider available.");
      return;
    }
    setTxBusy(label);
    setTxError(null);
    setTxSuccess(null);
    try {
      const hash = await sendOwnerTx(
        provider,
        ctx.boot.chainId,
        ownerAddr,
        ctx.boot.appAddress,
        calldata
      );
      setTxSuccess(`${label} confirmed (${hash.slice(0, 10)}…). Reload to apply.`);
    } catch (err) {
      setTxError((err as Error).message);
    } finally {
      setTxBusy(null);
    }
  }

  async function handleSaveTitle() {
    const trimmed = titleInput.trim();
    if (!trimmed) {
      setTxError("App title cannot be empty.");
      return;
    }
    await executeTx("Update App Title", encodeSetTitle(trimmed));
  }

  async function handleSaveModuleConfig() {
    if (!selectedConfigModId) return;
    const rawJson = (configDrafts[selectedConfigModId] || "{}").trim();
    let minified: string;
    try {
      minified = JSON.stringify(JSON.parse(rawJson));
    } catch {
      setTxError("Invalid JSON syntax in module configuration.");
      return;
    }
    const modName =
      ctx.boot.modules.find((m) => m.moduleId === selectedConfigModId)?.name ||
      "";
    const extHex = deriveExtensionCalldata(
      modName,
      minified,
      extDataDrafts[selectedConfigModId]
    );
    await executeTx(
      "Update Module Config",
      encodeSetModuleConfig(selectedConfigModId, minified, extHex)
    );
  }

  function handleAddModuleFromCatalog(summary: RegistryModuleSummary) {
    setStaged((prev) => [
      ...prev,
      {
        moduleId: summary.moduleId,
        name: `${summary.namespace}/${summary.slug}`,
        label: summary.label,
        kind: summary.latestKind,
        version: summary.latestVersion,
        latestVersion: summary.latestVersion,
        official: summary.official,
        configJson: "{}",
        isNew: true,
      },
    ]);
  }

  function handleRemoveStaged(moduleId: string) {
    setStaged((prev) => prev.filter((m) => m.moduleId !== moduleId));
  }

  function handleVersionChange(moduleId: string, nextVer: number) {
    setStaged((prev) =>
      prev.map((m) =>
        m.moduleId === moduleId ? { ...m, version: nextVer } : m
      )
    );
  }

  async function handleApplyModules() {
    const nextRefs: ModuleRefInput[] = staged.map((m) => ({
      moduleId: m.moduleId,
      version: m.version,
    }));
    const cfgs: ModuleConfigWriteInput[] = [];
    for (const m of staged) {
      const autoExt = deriveExtensionCalldata(m.name, m.configJson || "{}");
      if (
        m.isNew &&
        ((m.configJson && m.configJson.trim() !== "{}") || autoExt !== "0x")
      ) {
        try {
          const minified = JSON.stringify(JSON.parse(m.configJson || "{}"));
          cfgs.push({
            moduleId: m.moduleId,
            configJson: minified,
            extensionData: deriveExtensionCalldata(m.name, minified),
          });
        } catch {
          setTxError(`Invalid config JSON for ${m.name}`);
          return;
        }
      }
    }
    await executeTx(
      "Update Installed Modules",
      encodeSetModules(nextRefs, cfgs)
    );
  }

  const selectedMod = ctx.boot.modules.find(
    (m) => m.moduleId === selectedConfigModId
  );
  const selectedManifest = selectedConfigModId
    ? manifests[selectedConfigModId]
    : null;
  const hasZeroExtension =
    !selectedMod ||
    selectedMod.extension === "0x0000000000000000000000000000000000000000";

  const stagedIds = new Set(staged.map((s) => s.moduleId.toLowerCase()));
  const addableCatalog = catalog.filter(
    (s) =>
      !stagedIds.has(s.moduleId.toLowerCase()) &&
      `${s.namespace}/${s.slug}` !== ADMIN_SLUG &&
      s.latestKind !== "kernel"
  );

  const inputStyle = {
    width: "100%",
    boxSizing: "border-box" as const,
    padding: "0.42rem 0.6rem",
    borderRadius: "0.45rem",
    border: "1px solid var(--border)",
    background: "var(--bg)",
    color: "var(--text)",
    font: "inherit",
    fontSize: "0.8rem",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
      {/* Drawer Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          borderBottom: "1px solid var(--border)",
          paddingBottom: "0.65rem",
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: "1rem" }}>Manage On-Chain App</h2>
          <div style={{ fontSize: "0.72rem", color: "var(--muted)" }}>
            <code>{shortAddress(ctx.boot.appAddress)}</code> · Owner{" "}
            <code>{shortAddress(ctx.boot.owner)}</code>
          </div>
        </div>
        <button type="button" class="mth-btn" onClick={onClose}>
          Close
        </button>
      </div>

      {/* Section Switcher */}
      <div style={{ display: "flex", gap: "0.35rem" }}>
        {(
          [
            ["configs", "Title & Configs"],
            ["modules", "Modules"],
            ["freeze", "Freeze / Lock"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            class={`mth-btn ${section === id ? "pri" : ""}`}
            onClick={() => {
              setTxError(null);
              setSection(id);
            }}
            style={{ flex: 1 }}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Transaction Feedback Banners */}
      {txError && (
        <div
          style={{
            padding: "0.55rem 0.75rem",
            borderRadius: "0.45rem",
            border: "1px solid rgba(255,95,95,0.4)",
            background: "rgba(255,95,95,0.1)",
            color: "#ff9b9b",
            fontSize: "0.76rem",
          }}
        >
          {txError}
        </div>
      )}
      {txSuccess && (
        <div
          style={{
            padding: "0.6rem 0.75rem",
            borderRadius: "0.45rem",
            border: "1px solid rgba(46,204,113,0.4)",
            background: "rgba(46,204,113,0.1)",
            color: "#5be39b",
            fontSize: "0.76rem",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "0.5rem",
          }}
        >
          <span>{txSuccess}</span>
          <button
            type="button"
            class="mth-btn pri"
            onClick={() => window.location.reload()}
          >
            Reload App
          </button>
        </div>
      )}

      {/* TAB 1: TITLE & MODULE CONFIGS */}
      {section === "configs" && (
        <div style={{ display: "grid", gap: "0.9rem" }}>
          <div
            style={{
              padding: "0.75rem",
              borderRadius: "0.55rem",
              border: "1px solid var(--border)",
              background: "rgba(255,255,255,0.015)",
            }}
          >
            <label
              style={{
                display: "block",
                fontSize: "0.76rem",
                fontWeight: 600,
                marginBottom: "0.35rem",
              }}
            >
              App Title (<code>setTitle</code>)
            </label>
            <div style={{ display: "flex", gap: "0.45rem" }}>
              <input
                type="text"
                value={titleInput}
                onInput={(e) =>
                  setTitleInput((e.target as HTMLInputElement).value)
                }
                style={inputStyle}
              />
              <button
                type="button"
                class="mth-btn pri"
                disabled={Boolean(txBusy)}
                onClick={() => void handleSaveTitle()}
              >
                Save
              </button>
            </div>
          </div>

          <div
            style={{
              padding: "0.75rem",
              borderRadius: "0.55rem",
              border: "1px solid var(--border)",
              background: "rgba(255,255,255,0.015)",
            }}
          >
            <label
              style={{
                display: "block",
                fontSize: "0.76rem",
                fontWeight: 600,
                marginBottom: "0.35rem",
              }}
            >
              Per-Module Config (<code>setModuleConfig</code>)
            </label>
            <select
              value={selectedConfigModId}
              onChange={(e) =>
                setSelectedConfigModId((e.target as HTMLSelectElement).value)
              }
              style={{ ...inputStyle, marginBottom: "0.6rem" }}
            >
              {ctx.boot.modules.map((m) => (
                <option key={m.moduleId} value={m.moduleId}>
                  {m.label} ({m.name}@v{m.version})
                </option>
              ))}
            </select>

            {selectedManifest?.description && (
              <p
                style={{
                  margin: "0 0 0.55rem",
                  fontSize: "0.73rem",
                  color: "var(--muted)",
                }}
              >
                {selectedManifest.description}
              </p>
            )}

            {selectedManifest?.configSchema?.properties && (
              <SchemaConfigFields
                schemaProps={selectedManifest.configSchema.properties}
                jsonText={configDrafts[selectedConfigModId] || "{}"}
                onJsonChange={(next) =>
                  setConfigDrafts((prev) => ({
                    ...prev,
                    [selectedConfigModId]: next,
                  }))
                }
              />
            )}

            <label
              style={{
                display: "block",
                fontSize: "0.72rem",
                color: "var(--muted)",
                marginBottom: "0.22rem",
              }}
            >
              Raw On-Chain JSON Config
            </label>
            <textarea
              rows={5}
              value={configDrafts[selectedConfigModId] || "{}"}
              onInput={(e) =>
                setConfigDrafts((prev) => ({
                  ...prev,
                  [selectedConfigModId]: (e.target as HTMLTextAreaElement).value,
                }))
              }
              style={{
                ...inputStyle,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: "0.75rem",
                resize: "vertical",
              }}
            />

            {!hasZeroExtension && (
              <div style={{ marginTop: "0.5rem" }}>
                <label
                  style={{
                    display: "block",
                    fontSize: "0.72rem",
                    color: "var(--muted)",
                    marginBottom: "0.22rem",
                  }}
                >
                  Optional Extension ABI Calldata (<code>0x…</code>)
                </label>
                <input
                  type="text"
                  value={extDataDrafts[selectedConfigModId] || ""}
                  onInput={(e) =>
                    setExtDataDrafts((prev) => ({
                      ...prev,
                      [selectedConfigModId]: (e.target as HTMLInputElement)
                        .value,
                    }))
                  }
                  placeholder="0x"
                  style={inputStyle}
                />
              </div>
            )}

            <div
              style={{
                marginTop: "0.65rem",
                display: "flex",
                justifyContent: "flex-end",
              }}
            >
              <button
                type="button"
                class="mth-btn pri"
                disabled={Boolean(txBusy)}
                onClick={() => void handleSaveModuleConfig()}
              >
                {txBusy === "Update Module Config"
                  ? "Submitting…"
                  : "Save Module Config"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ADD / REMOVE / UPGRADE MODULES */}
      {section === "modules" && (
        <div style={{ display: "grid", gap: "0.85rem" }}>
          <div>
            <div
              style={{
                fontSize: "0.76rem",
                fontWeight: 600,
                marginBottom: "0.4rem",
              }}
            >
              Active &amp; Staged Modules
            </div>
            <div style={{ display: "grid", gap: "0.45rem" }}>
              {staged.map((m) => (
                <div
                  key={m.moduleId}
                  style={{
                    padding: "0.55rem 0.65rem",
                    borderRadius: "0.45rem",
                    border: "1px solid var(--border)",
                    background: "var(--bg)",
                    fontSize: "0.77rem",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "0.4rem",
                    }}
                  >
                    <div>
                      <strong>{m.label}</strong>{" "}
                      <code style={{ color: "var(--muted)", fontSize: "0.72rem" }}>
                        {m.name}
                      </code>
                      <span
                        style={{
                          marginLeft: "0.35rem",
                          fontSize: "0.66rem",
                          color: "var(--muted)",
                        }}
                      >
                        [{m.kind}]
                      </span>
                    </div>

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "0.35rem",
                      }}
                    >
                      <select
                        value={m.version}
                        onChange={(e) =>
                          handleVersionChange(
                            m.moduleId,
                            Number((e.target as HTMLSelectElement).value)
                          )
                        }
                        style={{
                          padding: "0.2rem 0.35rem",
                          borderRadius: "0.35rem",
                          border: "1px solid var(--border)",
                          background: "var(--panel)",
                          color: "var(--text)",
                          fontSize: "0.72rem",
                        }}
                      >
                        {Array.from(
                          { length: Math.max(m.latestVersion, m.version) },
                          (_, i) => i + 1
                        ).map((ver) => (
                          <option key={ver} value={ver}>
                            v{ver}
                          </option>
                        ))}
                      </select>

                      {m.latestVersion > m.version && (
                        <button
                          type="button"
                          class="mth-btn pri"
                          onClick={() =>
                            handleVersionChange(m.moduleId, m.latestVersion)
                          }
                          style={{ padding: "0.2rem 0.45rem", fontSize: "0.7rem" }}
                        >
                          Upgrade v{m.latestVersion}
                        </button>
                      )}

                      {m.kind !== "kernel" && (
                        <button
                          type="button"
                          class="mth-btn"
                          onClick={() => handleRemoveStaged(m.moduleId)}
                          style={{ padding: "0.2rem 0.45rem", fontSize: "0.7rem" }}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {m.isNew && (
                    <div style={{ marginTop: "0.45rem" }}>
                      <input
                        type="text"
                        value={m.configJson}
                        onInput={(e) => {
                          const val = (e.target as HTMLInputElement).value;
                          setStaged((prev) =>
                            prev.map((x) =>
                              x.moduleId === m.moduleId
                                ? { ...x, configJson: val }
                                : x
                            )
                          );
                        }}
                        placeholder='Initial config JSON (e.g. {"historyMode":"p2p-sync"})'
                        style={{ ...inputStyle, fontSize: "0.73rem" }}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {compositionError && (
            <div
              style={{
                padding: "0.5rem 0.65rem",
                borderRadius: "0.45rem",
                border: "1px solid rgba(255,155,100,0.45)",
                background: "rgba(255,155,100,0.1)",
                color: "#ffc299",
                fontSize: "0.73rem",
              }}
            >
              {compositionError}
            </div>
          )}

          <button
            type="button"
            class="mth-btn pri"
            disabled={Boolean(txBusy) || Boolean(compositionError)}
            onClick={() => void handleApplyModules()}
          >
            {txBusy === "Update Installed Modules"
              ? "Submitting setModules…"
              : "Apply Module Changes (setModules)"}
          </button>

          <div
            style={{
              borderTop: "1px solid var(--border)",
              paddingTop: "0.7rem",
            }}
          >
            <div
              style={{
                fontSize: "0.76rem",
                fontWeight: 600,
                marginBottom: "0.4rem",
              }}
            >
              Add from On-Chain ModuleRegistry{" "}
              {loadingCatalog && "(Loading…)"}
            </div>
            {addableCatalog.length === 0 ? (
              <div style={{ fontSize: "0.74rem", color: "var(--muted)" }}>
                All registered modules in ModuleRegistry are already staged.
              </div>
            ) : (
              <div style={{ display: "grid", gap: "0.4rem" }}>
                {addableCatalog.map((s) => (
                  <div
                    key={s.moduleId}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "0.5rem 0.65rem",
                      borderRadius: "0.45rem",
                      border: "1px solid var(--border)",
                      background: "rgba(255,255,255,0.015)",
                      fontSize: "0.76rem",
                    }}
                  >
                    <div>
                      <strong>{s.label}</strong>{" "}
                      <code style={{ fontSize: "0.71rem", color: "var(--muted)" }}>
                        {s.namespace}/{s.slug}@v{s.latestVersion}
                      </code>{" "}
                      <span style={{ fontSize: "0.68rem", color: "var(--muted)" }}>
                        [{s.latestKind}]
                      </span>
                    </div>
                    <button
                      type="button"
                      class="mth-btn"
                      onClick={() => handleAddModuleFromCatalog(s)}
                    >
                      + Add
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: FREEZE & RENOUNCE */}
      {section === "freeze" && (
        <div
          style={{
            padding: "0.85rem",
            borderRadius: "0.55rem",
            border: "1px solid rgba(255,155,100,0.35)",
            background: "rgba(255,155,100,0.05)",
            display: "grid",
            gap: "0.75rem",
            fontSize: "0.79rem",
          }}
        >
          <div>
            <strong style={{ fontSize: "0.86rem" }}>
              Permanent Immutability Controls
            </strong>
            <p
              style={{
                margin: "0.35rem 0 0",
                color: "var(--muted)",
                lineHeight: 1.45,
                fontSize: "0.75rem",
              }}
            >
              Freezing permanently disables <code>setModules</code>,{" "}
              <code>setModuleConfig</code>, <code>setTitle</code>,{" "}
              <code>transferOwnership</code>, and removes the implicit{" "}
              <code>official/admin</code> bundle from contract HTML forever.
            </p>
          </div>

          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "0.45rem",
              cursor: "pointer",
              fontSize: "0.75rem",
            }}
          >
            <input
              type="checkbox"
              checked={confirmFreeze}
              onChange={(e) =>
                setConfirmFreeze((e.target as HTMLInputElement).checked)
              }
              style={{ marginTop: "0.15rem" }}
            />
            <span>
              I understand freezing <code>{shortAddress(ctx.boot.appAddress)}</code>{" "}
              is irreversible on-chain and cannot be undone.
            </span>
          </label>

          <div style={{ display: "grid", gap: "0.55rem" }}>
            <div
              style={{
                padding: "0.65rem",
                borderRadius: "0.45rem",
                border: "1px solid var(--border)",
                background: "var(--bg)",
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: "0.2rem" }}>
                Option A · Freeze App (<code>freeze()</code>)
              </div>
              <div
                style={{
                  fontSize: "0.72rem",
                  color: "var(--muted)",
                  marginBottom: "0.5rem",
                }}
              >
                Locks code &amp; configs forever while keeping{" "}
                <code>owner = {shortAddress(ctx.boot.owner)}</code> for read-only
                identity badges and extensions.
              </div>
              <button
                type="button"
                class="mth-btn"
                disabled={!confirmFreeze || Boolean(txBusy)}
                onClick={() => void executeTx("Freeze App", encodeFreeze())}
                style={{ width: "100%" }}
              >
                {txBusy === "Freeze App" ? "Freezing…" : "Freeze App Forever"}
              </button>
            </div>

            <div
              style={{
                padding: "0.65rem",
                borderRadius: "0.45rem",
                border: "1px solid rgba(255,95,95,0.35)",
                background: "var(--bg)",
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: "0.2rem" }}>
                Option B · Zero-Owner Renounce &amp; Freeze (
                <code>renounceAndFreeze()</code>)
              </div>
              <div
                style={{
                  fontSize: "0.72rem",
                  color: "var(--muted)",
                  marginBottom: "0.5rem",
                }}
              >
                Atomically sets <code>owner = 0x0000…0000</code> and{" "}
                <code>frozen = true</code> for total zero-admin censorship
                resistance.
              </div>
              <button
                type="button"
                class="mth-btn pri"
                disabled={!confirmFreeze || Boolean(txBusy)}
                onClick={() =>
                  void executeTx(
                    "Renounce & Freeze",
                    encodeRenounceAndFreeze()
                  )
                }
                style={{
                  width: "100%",
                  background: "#d94848",
                  borderColor: "#d94848",
                }}
              >
                {txBusy === "Renounce & Freeze"
                  ? "Renouncing…"
                  : "Renounce Ownership (0x0) & Freeze Forever"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const adminModule: ModuleDefinition = {
  id: "official/admin",
  slots: {
    drawer(el, ctx, onClose) {
      render(<AdminDrawerView ctx={ctx} onClose={onClose} />, el);
      return () => render(null, el);
    },
  },
};

export default adminModule;

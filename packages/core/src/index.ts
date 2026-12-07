import {
  createIdentityService,
  isUserRejectedError,
  shortAddress,
} from "./identity.ts";
import type {
  AppContext,
  BootModuleEntry,
  CleanupFn,
  ModuleDefinition,
  ModulethBootPayload,
  ServiceContainer,
} from "./types.ts";

export * from "./types.ts";
export { shortAddress } from "./identity.ts";

function createServiceContainer(): ServiceContainer {
  const store = new Map<string, unknown>();
  const subs = new Map<string, Set<(val: unknown) => void>>();

  return {
    provide<T>(capability: string, instance: T) {
      store.set(capability, instance);
      const listeners = subs.get(capability);
      if (listeners) {
        for (const cb of listeners) cb(instance);
      }
    },
    use<T>(capability: string): T | undefined {
      return store.get(capability) as T | undefined;
    },
    waitFor<T>(capability: string, timeoutMs = 10_000): Promise<T> {
      if (store.has(capability)) {
        return Promise.resolve(store.get(capability) as T);
      }
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          unsub();
          reject(new Error(`Timed out waiting for capability: ${capability}`));
        }, timeoutMs);
        const unsub = this.subscribe<T>(capability, (val) => {
          clearTimeout(timer);
          unsub();
          resolve(val);
        });
      });
    },
    subscribe<T>(capability: string, cb: (instance: T) => void): CleanupFn {
      let set = subs.get(capability);
      if (!set) {
        set = new Set();
        subs.set(capability, set);
      }
      const wrapped = (v: unknown) => cb(v as T);
      set.add(wrapped);
      if (store.has(capability)) {
        cb(store.get(capability) as T);
      }
      return () => set!.delete(wrapped);
    },
  };
}

function parseModuleConfig(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function chainLabel(chainId: number): string {
  if (chainId === 8453) return "Base";
  if (chainId === 84532) return "Base Sepolia";
  if (chainId === 1) return "Ethereum";
  if (chainId === 11155111) return "Sepolia";
  if (chainId === 31337) return "Anvil #31337";
  return `Chain #${chainId}`;
}

const SHELL_CSS = `
.mth-shell{display:flex;flex-direction:column;height:100vh;background:var(--bg);color:var(--text)}
.mth-hdr{display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding:.65rem 1rem;background:var(--panel);border-bottom:1px solid var(--border);flex-wrap:wrap}
.mth-brand{display:flex;align-items:center;gap:.6rem;min-width:0}
.mth-title{font-weight:650;font-size:.98rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mth-pill{display:inline-flex;align-items:center;gap:.35rem;font-size:.75rem;padding:.22rem .55rem;border-radius:999px;border:1px solid var(--border);background:rgba(255,255,255,.03);color:var(--muted);white-space:nowrap}
.mth-pill.ok{border-color:rgba(46,204,113,.35);color:#5be39b;background:rgba(46,204,113,.08)}
.mth-pill.warn{border-color:rgba(91,140,255,.35);color:#8fb2ff;background:rgba(91,140,255,.08)}
.mth-actions{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
.mth-hdr-slots{display:flex;align-items:center;gap:.5rem}
.mth-btn{cursor:pointer;font:inherit;font-size:.78rem;font-weight:550;padding:.32rem .68rem;border-radius:.45rem;border:1px solid var(--border);background:#1b2233;color:var(--text);transition:border-color .15s,background .15s}
.mth-btn:hover{border-color:var(--accent);background:#222c42}
.mth-btn.pri{background:var(--accent);border-color:var(--accent);color:#fff}
.mth-tabs{display:flex;gap:.25rem;padding:0 1rem;background:var(--panel);border-bottom:1px solid var(--border);overflow-x:auto}
.mth-tab{cursor:pointer;background:none;border:0;border-bottom:2px solid transparent;color:var(--muted);padding:.6rem .85rem;font:inherit;font-size:.85rem;font-weight:550;white-space:nowrap}
.mth-tab:hover{color:var(--text)}
.mth-tab.act{color:var(--text);border-bottom-color:var(--accent)}
.mth-stage{flex:1;min-height:0;overflow:auto;position:relative}
.mth-empty{padding:2.5rem;text-align:center;color:var(--muted);font-size:.9rem}
.mth-drawer-bg{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;justify-content:flex-end;z-index:50}
.mth-drawer{width:min(460px,94vw);height:100%;background:var(--panel);border-left:1px solid var(--border);overflow:auto;padding:1rem}
.mth-err{margin:1rem;padding:.85rem 1rem;border-radius:.5rem;border:1px solid rgba(255,95,95,.4);background:rgba(255,95,95,.08);color:#ff9b9b;font-size:.85rem}
`;

let booted = false;

export async function bootKernel(): Promise<void> {
  if (booted || typeof document === "undefined") return;
  const bootEl = document.getElementById("moduleth-boot");
  const rootEl = document.getElementById("app");
  if (!bootEl || !rootEl) return;
  booted = true;

  const boot = JSON.parse(bootEl.textContent || "{}") as ModulethBootPayload;
  const services = createServiceContainer();
  const identity = await createIdentityService(boot);

  const styleEl = document.createElement("style");
  styleEl.textContent = SHELL_CSS;
  document.head.appendChild(styleEl);

  rootEl.innerHTML = "";
  const shell = document.createElement("div");
  shell.className = "mth-shell";

  const hdr = document.createElement("header");
  hdr.className = "mth-hdr";

  const brand = document.createElement("div");
  brand.className = "mth-brand";

  const titleEl = document.createElement("span");
  titleEl.className = "mth-title";
  titleEl.textContent = boot.appTitle || "Moduleth App";

  const chainPill = document.createElement("span");
  chainPill.className = "mth-pill";
  chainPill.textContent = chainLabel(boot.chainId);

  const isZeroOwner =
    boot.owner.toLowerCase() === "0x0000000000000000000000000000000000000000";
  const trustPill = document.createElement("span");
  trustPill.className = `mth-pill ${boot.frozen ? "ok" : "warn"}`;
  trustPill.title = boot.frozen
    ? isZeroOwner
      ? "Contract is permanently frozen with zero owner (0x0); modules and configs can never change."
      : "Contract is permanently frozen; modules and configs can never change."
    : `Upgradeable by owner ${boot.owner}`;
  trustPill.textContent = boot.frozen
    ? "Frozen · Immutable"
    : `Owner · ${shortAddress(boot.owner)}`;

  brand.append(titleEl, chainPill, trustPill);

  const actions = document.createElement("div");
  actions.className = "mth-actions";

  const hdrSlots = document.createElement("div");
  hdrSlots.className = "mth-hdr-slots";

  const idGroup = document.createElement("div");
  idGroup.className = "mth-actions";

  actions.append(hdrSlots, idGroup);
  hdr.append(brand, actions);

  const tabBar = document.createElement("nav");
  tabBar.className = "mth-tabs";

  const stage = document.createElement("main");
  stage.className = "mth-stage";

  shell.append(hdr, tabBar, stage);
  rootEl.appendChild(shell);

  let drawerCleanup: CleanupFn | void;
  async function openOwnerDrawer() {
    if (!boot.adminEntry) return;
    const overlay = document.createElement("div");
    overlay.className = "mth-drawer-bg";
    const panel = document.createElement("aside");
    panel.className = "mth-drawer";
    panel.innerHTML = `<div class="mth-empty">Loading Owner Module from SSTORE2…</div>`;
    overlay.appendChild(panel);
    const close = () => {
      if (drawerCleanup) drawerCleanup();
      drawerCleanup = undefined;
      overlay.remove();
    };
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.body.appendChild(overlay);

    try {
      const modNs = (await import(boot.adminEntry)) as {
        default: ModuleDefinition;
      };
      panel.innerHTML = "";
      const adminEntryMeta: BootModuleEntry = {
        moduleId: "0x",
        name: "official/admin",
        version: 1,
        kind: "service",
        label: "Admin",
        entry: boot.adminEntry,
        official: true,
        extension: "0x0000000000000000000000000000000000000000",
        configJson: "{}",
      };
      const ctx: AppContext = {
        boot,
        module: adminEntryMeta,
        config: {},
        services,
        identity,
      };
      drawerCleanup = modNs.default.slots?.drawer?.(panel, ctx, close);
    } catch (err) {
      panel.innerHTML = `<div class="mth-err">Failed to load Admin module: ${
        (err as Error).message
      }</div>`;
    }
  }

  function renderIdentityControls() {
    idGroup.innerHTML = "";
    const del = identity.delegation;
    const idPill = document.createElement("span");
    idPill.className = `mth-pill ${del ? "ok" : ""}`;
    idPill.textContent = del
      ? `0x · ${shortAddress(del.wallet)}`
      : identity.sessionId;
    idGroup.appendChild(idPill);

    if (!del) {
      let abortCtrl: AbortController | null = null;
      const linkBtn = document.createElement("button");
      linkBtn.className = "mth-btn pri";
      linkBtn.textContent = "Link Wallet";
      linkBtn.onclick = async () => {
        if (abortCtrl) {
          abortCtrl.abort();
          return;
        }
        abortCtrl = new AbortController();
        linkBtn.className = "mth-btn";
        linkBtn.textContent = "Check Wallet · Cancel";
        linkBtn.title = "Click to stop waiting on your wallet extension";
        try {
          await identity.linkWallet(undefined, {
            signal: abortCtrl.signal,
            onPendingExtension: () => {
              linkBtn.textContent = "Open Extension Icon · Cancel";
              linkBtn.title =
                "A login/permission request is waiting on your browser wallet icon (top-right toolbar). Unlock it there, or click here to cancel.";
            },
          });
        } catch (err) {
          if (!isUserRejectedError(err)) {
            alert((err as Error).message);
          }
        } finally {
          abortCtrl = null;
          if (!identity.delegation) {
            linkBtn.className = "mth-btn pri";
            linkBtn.textContent = "Link Wallet";
            linkBtn.title = "";
          }
        }
      };
      idGroup.appendChild(linkBtn);
    } else {
      if (
        !boot.frozen &&
        boot.adminEntry &&
        del.wallet.toLowerCase() === boot.owner.toLowerCase()
      ) {
        const adminBtn = document.createElement("button");
        adminBtn.className = "mth-btn";
        adminBtn.textContent = "Manage App";
        adminBtn.onclick = () => void openOwnerDrawer();
        idGroup.appendChild(adminBtn);
      }
      const unlinkBtn = document.createElement("button");
      unlinkBtn.className = "mth-btn";
      unlinkBtn.textContent = "Unlink";
      unlinkBtn.onclick = () => identity.unlinkWallet();
      idGroup.appendChild(unlinkBtn);
    }
  }

  identity.onChange(renderIdentityControls);
  renderIdentityControls();

  function makeContext(entry: BootModuleEntry): AppContext {
    return {
      boot,
      module: entry,
      config: parseModuleConfig(entry.configJson),
      services,
      identity,
    };
  }

  const moduleCache = new Map<string, Promise<ModuleDefinition>>();
  function loadModule(specifier: string): Promise<ModuleDefinition> {
    let p = moduleCache.get(specifier);
    if (!p) {
      p = import(specifier).then(
        (m: { default?: ModuleDefinition } & ModuleDefinition) => m.default ?? m
      );
      moduleCache.set(specifier, p);
    }
    return p;
  }

  // 1. Eagerly start background "service" modules & mount any header widgets
  const serviceEntries = boot.modules.filter(
    (m) => m.kind === "service" && m.entry
  );
  await Promise.all(
    serviceEntries.map(async (entry) => {
      try {
        const def = await loadModule(entry.entry);
        const ctx = makeContext(entry);
        await def.setup?.(ctx);
        if (def.slots?.header) {
          const slotEl = document.createElement("div");
          hdrSlots.appendChild(slotEl);
          def.slots.header(slotEl, ctx);
        }
      } catch (err) {
        console.error(`Failed to boot service module ${entry.name}:`, err);
      }
    })
  );

  // 2. Register lazy UI "tab" modules (fetched from SSTORE2 chunks on tab activation)
  const tabEntries = boot.modules.filter((m) => m.kind === "tab" && m.entry);
  if (tabEntries.length === 0) {
    tabBar.style.display = "none";
    stage.innerHTML = `<div class="mth-empty">No UI tab modules installed on this app.</div>`;
    return;
  }

  let activeCleanup: CleanupFn | void;
  let activeTabIndex = -1;
  const tabButtons: HTMLButtonElement[] = [];

  async function selectTab(index: number) {
    if (index === activeTabIndex) return;
    activeTabIndex = index;
    tabButtons.forEach((btn, idx) =>
      btn.classList.toggle("act", idx === index)
    );

    if (activeCleanup) {
      try {
        activeCleanup();
      } catch {}
      activeCleanup = undefined;
    }

    const entry = tabEntries[index];
    stage.innerHTML = `<div class="mth-empty">Loading ${entry.label || entry.name}…</div>`;

    try {
      const def = await loadModule(entry.entry);
      if (activeTabIndex !== index) return; // Superseded by faster click
      const ctx = makeContext(entry);
      await def.setup?.(ctx);
      stage.innerHTML = "";
      const container = document.createElement("div");
      container.style.height = "100%";
      stage.appendChild(container);
      activeCleanup = def.slots?.tab?.mount(container, ctx);
    } catch (err) {
      stage.innerHTML = `<div class="mth-err">Failed to load module <code>${entry.name}</code>: ${
        (err as Error).message
      }</div>`;
    }
  }

  tabEntries.forEach((entry, idx) => {
    const btn = document.createElement("button");
    btn.className = "mth-tab";
    btn.textContent = entry.label || entry.name;
    btn.onclick = () => void selectTab(idx);
    tabButtons.push(btn);
    tabBar.appendChild(btn);
  });

  await selectTab(0);
}

if (typeof document !== "undefined" && document.getElementById("moduleth-boot")) {
  void bootKernel();
}

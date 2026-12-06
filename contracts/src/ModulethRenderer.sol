// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base64} from "solady/utils/Base64.sol";
import {DynamicBufferLib} from "solady/utils/DynamicBufferLib.sol";
import {LibString} from "solady/utils/LibString.sol";
import {ModuleRegistry} from "./ModuleRegistry.sol";
import {
    AssetRef,
    ImportEntry,
    ModuleKind,
    ModuleRecord,
    ModuleRef
} from "./types/ModuleTypes.sol";
import {JsonEscape} from "./utils/JsonEscape.sol";
import {SSTORE2ChunkReader} from "./utils/SSTORE2ChunkReader.sol";

/// @title ModulethRenderer — Stateless on-chain HTML, Importmap, ERC-8244, and capability-derived CSP renderer
contract ModulethRenderer {
    using DynamicBufferLib for DynamicBufferLib.DynamicBuffer;

    bytes32 public constant ADMIN_MODULE_ID = keccak256("official/admin");
    bytes32 public constant CAP_TRANSPORT = keccak256("transport");
    bytes32 public constant CAP_CRDT = keccak256("crdt");
    bytes32 public constant CAP_WASM = keccak256("wasm");
    bytes32 public constant CAP_RPC = keccak256("rpc");
    bytes32 public constant CAP_NETWORK = keccak256("network");

    string internal constant BASE_HEAD_STYLE =
        "<style>:root{color-scheme:dark light;--bg:#0b0d12;--panel:#131722;--border:#232a3b;--text:#e8ecf4;--muted:#8b95ab;--accent:#5b8cff}html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}#app{height:100%}</style>";

    string internal constant STANDALONE_LOADER_JS =
        "(async()=>{const root=document.getElementById('app'),boot=JSON.parse(document.getElementById('moduleth-boot').textContent),plan=JSON.parse(document.getElementById('moduleth-bundle-map').textContent),RPCS={1:['https://ethereum-rpc.publicnode.com','https://eth.drpc.org','https://1rpc.io/eth'],8453:['https://base-rpc.publicnode.com','https://base.drpc.org','https://1rpc.io/base','https://mainnet.base.org'],84532:['https://base-sepolia-rpc.publicnode.com','https://base-sepolia.drpc.org','https://sepolia.base.org'],11155111:['https://ethereum-sepolia-rpc.publicnode.com','https://sepolia.drpc.org'],31337:['http://127.0.0.1:8545']},sKey='moduleth:rpc:'+boot.chainId;let memRpc='';function getRpc(){if(memRpc)return memRpc;try{return localStorage.getItem(sKey)||'';}catch{return '';}}function encAsset(s){const b=new TextEncoder().encode(s);let h='';for(let i=0;i<b.length;i++)h+=b[i].toString(16).padStart(2,'0');const p=h.length?h.padEnd(Math.ceil(h.length/64)*64,'0'):'';return '0xf494a84a'+'0'.repeat(62)+'20'+b.length.toString(16).padStart(64,'0')+p;}function decBytes(r){if(!r||r==='0x'||r.length<130)throw new Error('Empty eth_call result');const o=parseInt(r.slice(2,66),16)*2+2,n=parseInt(r.slice(o,o+64),16),s=r.slice(o+64,o+64+n*2),u=new Uint8Array(n);for(let i=0;i<n;i++)u[i]=parseInt(s.slice(i*2,i*2+2),16);return u;}async function sha256Hex(u){const d=new Uint8Array(await crypto.subtle.digest('SHA-256',u));let h='';for(let i=0;i<d.length;i++)h+=d[i].toString(16).padStart(2,'0');return h;}async function rpcPost(u,m,p){const ac=new AbortController(),t=setTimeout(()=>ac.abort(),12000);try{const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p}),signal:ac.signal});if(!r.ok)throw new Error('HTTP '+r.status+' from '+u);const j=await r.json();if(j.error||!j.result)throw new Error(j.error&&j.error.message||'RPC error from '+u);return j.result;}finally{clearTimeout(t);}}function rpcCall(u,d){return rpcPost(u,'eth_call',[{to:boot.appAddress,data:d},'latest']);}async function buildAssetFetcher(){const list=[],c=getRpc();if(c){const cid=await rpcPost(c,'eth_chainId',[]);if(parseInt(cid,16)!==boot.chainId)throw new Error('RPC chainId mismatch (expected '+boot.chainId+')');list.push(d=>rpcCall(c,d));}else if(window.ethereum&&window.ethereum.request){try{const cid=await Promise.race([window.ethereum.request({method:'eth_chainId'}),new Promise((_,x)=>setTimeout(()=>x(new Error('timeout')),1200))]);if(parseInt(cid,16)===boot.chainId)list.push(d=>window.ethereum.request({method:'eth_call',params:[{to:boot.appAddress,data:d},'latest']}));}catch{}}for(const u of RPCS[boot.chainId]||[])if(u!==c)list.push(d=>rpcCall(u,d));if(!list.length)throw new Error('No reachable RPC for chain #'+boot.chainId);let pref=0;return async a=>{const d=encAsset(a.path),exp=(a.sha256||'').toLowerCase();if(!/^[0-9a-f]{64}$/.test(exp))throw new Error('Missing on-chain sha256 for '+a.path);let err;for(let k=0;k<list.length;k++){const i=(pref+k)%list.length;try{const raw=decBytes(await list[i](d)),got=await sha256Hex(raw);if(got!==exp)throw new Error('SHA-256 mismatch for '+a.path+' (expected '+exp.slice(0,12)+'\\u2026, got '+got.slice(0,12)+'\\u2026)');pref=i;return raw;}catch(e){err=e;}}throw err||new Error('All RPC endpoints failed for '+a.path);};}async function run(){root.innerHTML='<div style=\"padding:2.5rem;text-align:center;color:var(--muted);font-size:.9rem\">Verifying &amp; bootstrapping SSTORE2 bundles from <code>'+boot.appAddress+'</code> (Chain #'+boot.chainId+')...</div>';try{const fetchAsset=await buildAssetFetcher(),blobs={};let n=0;async function worker(){while(n<plan.assets.length){const a=plan.assets[n++];let raw=await fetchAsset(a);if(a.gz){const buf=await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();raw=new Uint8Array(buf);}blobs[a.path]=URL.createObjectURL(new Blob([raw],{type:a.type}));}}await Promise.all(Array.from({length:Math.min(3,plan.assets.length)},worker));window.__MODULETH_BLOB_ASSETS__=blobs;const imports={};for(const[k,v]of Object.entries(plan.imports))if(blobs[v])imports[k]=blobs[v];const im=document.createElement('script');im.type='importmap';im.textContent=JSON.stringify({imports});document.head.appendChild(im);if(plan.csp){const m=document.createElement('meta');m.httpEquiv='Content-Security-Policy';m.content=plan.csp;document.head.appendChild(m);}const entry=imports[plan.entry];if(!entry)throw new Error('Missing kernel blob: '+plan.entry);const s=document.createElement('script');s.type='module';s.src=entry;document.head.appendChild(s);}catch(e){root.innerHTML='<div style=\"max-width:520px;margin:3rem auto;padding:1.25rem;border:1px solid var(--border);border-radius:.65rem;background:var(--panel)\"><h2 style=\"margin:0 0 .5rem;font-size:1.05rem\">Direct On-Chain Boot (ERC-8244)</h2><p id=\"mth-err-msg\" style=\"margin:0 0 .9rem;color:#ff9b9b;font-size:.85rem\"></p><label style=\"display:block;font-size:.8rem;color:var(--muted);margin-bottom:.35rem\">JSON-RPC URL for Chain #'+boot.chainId+'</label><div style=\"display:flex;gap:.5rem\"><input id=\"mth-rpc-in\" placeholder=\"http://127.0.0.1:8545 or https://...\" style=\"flex:1;padding:.45rem .65rem;border-radius:.45rem;border:1px solid var(--border);background:var(--bg);color:var(--text)\"/><button id=\"mth-rpc-go\" style=\"cursor:pointer;padding:.45rem .85rem;border-radius:.45rem;border:0;background:var(--accent);color:#fff;font-weight:600\">Connect</button></div></div>';document.getElementById('mth-err-msg').textContent=e&&e.message||String(e);const inp=document.getElementById('mth-rpc-in');inp.value=getRpc();document.getElementById('mth-rpc-go').onclick=()=>{const v=inp.value.trim();if(v){memRpc=v;try{localStorage.setItem(sKey,v);}catch{}}run();};}}await run();})();";

    struct RenderInput {
        address appAddress;
        address owner;
        bool frozen;
        string appTitle;
        ModuleRef[] activeModules;
        string[] moduleConfigs;
    }

    struct AppViewState {
        ModuleRecord[] records;
        bool hasImplicitAdmin;
        ModuleRecord adminRec;
        uint256 totalImports;
        uint256 totalAssets;
        string kernelEntry;
        bool hasWasm;
        bool hasTransport;
        bool hasRpc;
        bool hasNetwork;
    }

    address public immutable registry;

    constructor(address _registry) {
        registry = _registry;
    }

    function renderIndex(
        RenderInput calldata inp
    ) external view returns (string memory indexHtml, string memory httpCsp) {
        AppViewState memory st = _loadAppViewState(inp.frozen, inp.activeModules);

        DynamicBufferLib.DynamicBuffer memory importmapBuf;
        importmapBuf.reserve(1024);
        importmapBuf.p("{\"imports\":{");
        _appendImportSpecifiers(importmapBuf, st, true);
        importmapBuf.p("}}");
        bytes memory importmapBytes = importmapBuf.data;

        bytes memory entryScriptBytes = abi.encodePacked(
            "import \"",
            JsonEscape.escapeJson(st.kernelEntry),
            "\";"
        );

        string memory importmapHash = Base64.encode(abi.encodePacked(sha256(importmapBytes)));
        string memory entryHash = Base64.encode(abi.encodePacked(sha256(entryScriptBytes)));

        string memory metaCsp = string.concat(
            "default-src 'self'; base-uri 'none'; object-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src ",
            _gatewayConnectSrc(st),
            "; script-src 'self'",
            st.hasWasm ? " 'wasm-unsafe-eval'" : "",
            " 'sha256-",
            importmapHash,
            "' 'sha256-",
            entryHash,
            "'"
        );
        httpCsp = string.concat(metaCsp, "; frame-ancestors 'none'");

        DynamicBufferLib.DynamicBuffer memory buf;
        buf.reserve(4096);
        buf.p("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"/>");
        buf.p("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>");
        buf.p("<meta http-equiv=\"Content-Security-Policy\" content=\"");
        buf.p(bytes(metaCsp));
        buf.p("\"/><title>");
        buf.p(bytes(JsonEscape.escapeHtml(inp.appTitle)));
        buf.p("</title>");
        buf.p(bytes(BASE_HEAD_STYLE));

        buf.p("<script type=\"importmap\">");
        buf.p(importmapBytes);
        buf.p("</script>");

        _appendBootScriptTag(buf, inp, st);

        buf.p("</head><body><div id=\"app\"></div><script type=\"module\">");
        buf.p(entryScriptBytes);
        buf.p("</script></body></html>");

        indexHtml = string(buf.data);
    }

    function renderStandalone(RenderInput calldata inp) external view returns (string memory) {
        AppViewState memory st = _loadAppViewState(inp.frozen, inp.activeModules);

        string memory bootstrapMetaCsp = string.concat(
            "default-src 'none'; base-uri 'none'; object-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src ",
            st.hasWasm ? "blob: " : "",
            "https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; script-src 'self' blob: 'unsafe-inline'",
            st.hasWasm ? " 'wasm-unsafe-eval'" : ""
        );

        string memory postBootCsp = string.concat(
            "script-src blob:",
            st.hasWasm ? " 'wasm-unsafe-eval'" : "",
            "; connect-src ",
            _standaloneConnectSrc(st)
        );

        DynamicBufferLib.DynamicBuffer memory buf;
        buf.reserve(8192);
        buf.p("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"/>");
        buf.p("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>");
        buf.p("<meta http-equiv=\"Content-Security-Policy\" content=\"");
        buf.p(bytes(bootstrapMetaCsp));
        buf.p("\"/><title>");
        buf.p(bytes(JsonEscape.escapeHtml(inp.appTitle)));
        buf.p("</title>");
        buf.p(bytes(BASE_HEAD_STYLE));

        _appendBootScriptTag(buf, inp, st);

        buf.p("<script id=\"moduleth-bundle-map\" type=\"application/json\">{\"entry\":\"");
        buf.p(bytes(JsonEscape.escapeJson(st.kernelEntry)));
        buf.p("\",\"csp\":\"");
        buf.p(bytes(JsonEscape.escapeJson(postBootCsp)));
        buf.p("\",\"imports\":{");
        _appendImportSpecifiers(buf, st, false);
        buf.p("},\"assets\":[");
        _appendUniqueAssetsJson(buf, st);
        buf.p("]}</script></head><body><div id=\"app\"></div><script>");
        buf.p(bytes(STANDALONE_LOADER_JS));
        buf.p("</script></body></html>");

        return string(buf.data);
    }

    function _loadAppViewState(
        bool isFrozen,
        ModuleRef[] calldata activeModules
    ) internal view returns (AppViewState memory st) {
        ModuleRegistry reg = ModuleRegistry(registry);
        uint256 len = activeModules.length;
        st.records = new ModuleRecord[](len);
        st.kernelEntry = "@moduleth/core";

        bool hasExplicitAdmin = false;
        for (uint256 i = 0; i < len; i++) {
            if (activeModules[i].moduleId == ADMIN_MODULE_ID) {
                hasExplicitAdmin = true;
            }
            ModuleRecord memory rec = reg.getModuleVersion(
                activeModules[i].moduleId,
                activeModules[i].version
            );
            st.records[i] = rec;
            st.totalImports += rec.imports.length;
            st.totalAssets += rec.assets.length;
            if (rec.kind == ModuleKind.Kernel && bytes(rec.entrySpecifier).length > 0) {
                st.kernelEntry = rec.entrySpecifier;
            }
            _accumulateCapabilities(st, rec);
        }

        if (!isFrozen && !hasExplicitAdmin) {
            uint32 adminVer = reg.latestVersion(ADMIN_MODULE_ID);
            if (adminVer > 0) {
                st.hasImplicitAdmin = true;
                st.adminRec = reg.getModuleVersion(ADMIN_MODULE_ID, adminVer);
                st.totalImports += st.adminRec.imports.length;
                st.totalAssets += st.adminRec.assets.length;
                _accumulateCapabilities(st, st.adminRec);
            }
        }
    }

    function _accumulateCapabilities(AppViewState memory st, ModuleRecord memory rec) internal pure {
        for (uint256 i = 0; i < rec.provides.length; i++) {
            _flagCapability(st, rec.provides[i]);
        }
        for (uint256 i = 0; i < rec.requires.length; i++) {
            _flagCapability(st, rec.requires[i]);
        }
        for (uint256 a = 0; a < rec.assets.length; a++) {
            if (keccak256(bytes(rec.assets[a].contentType)) == keccak256("application/wasm")) {
                st.hasWasm = true;
            }
        }
    }

    function _flagCapability(AppViewState memory st, bytes32 cap) internal pure {
        if (cap == CAP_WASM || cap == CAP_CRDT) {
            st.hasWasm = true;
        } else if (cap == CAP_TRANSPORT) {
            st.hasTransport = true;
        } else if (cap == CAP_RPC) {
            st.hasRpc = true;
        } else if (cap == CAP_NETWORK) {
            st.hasNetwork = true;
        }
    }

    function _gatewayConnectSrc(AppViewState memory st) internal pure returns (string memory) {
        if (st.hasTransport) {
            return "'self' wss: https: ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*";
        }
        if (st.hasRpc || st.hasNetwork) {
            return "'self' https: http://127.0.0.1:* http://localhost:*";
        }
        return "'self'";
    }

    function _standaloneConnectSrc(AppViewState memory st) internal pure returns (string memory) {
        string memory pre = st.hasWasm ? "blob: " : "";
        if (st.hasTransport) {
            return string.concat(
                pre,
                "wss: https: ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*"
            );
        }
        if (st.hasRpc || st.hasNetwork) {
            return string.concat(pre, "https: http://127.0.0.1:* http://localhost:*");
        }
        return st.hasWasm ? "blob:" : "'none'";
    }

    function _appendBootScriptTag(
        DynamicBufferLib.DynamicBuffer memory buf,
        RenderInput calldata inp,
        AppViewState memory st
    ) internal view {
        buf.p("<script id=\"moduleth-boot\" type=\"application/json\">{");
        buf.p("\"chainId\":");
        buf.p(bytes(LibString.toString(block.chainid)));
        buf.p(",\"appAddress\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(inp.appAddress)));
        buf.p("\",\"registryAddress\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(registry)));
        buf.p("\",\"appTitle\":\"");
        buf.p(bytes(JsonEscape.escapeJson(inp.appTitle)));
        buf.p("\",\"owner\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(inp.owner)));
        buf.p("\",\"frozen\":");
        buf.p(inp.frozen ? bytes("true") : bytes("false"));
        if (st.hasImplicitAdmin && bytes(st.adminRec.entrySpecifier).length > 0) {
            buf.p(",\"adminEntry\":\"");
            buf.p(bytes(JsonEscape.escapeJson(st.adminRec.entrySpecifier)));
            buf.p("\"");
        }
        buf.p(",\"modules\":[");
        for (uint256 i = 0; i < st.records.length; i++) {
            if (i > 0) buf.p(",");
            _appendModuleBootJson(buf, st.records[i], inp.moduleConfigs[i]);
        }
        buf.p("]}</script>");
    }

    function _appendModuleBootJson(
        DynamicBufferLib.DynamicBuffer memory buf,
        ModuleRecord memory rec,
        string calldata cfg
    ) internal pure {
        buf.p("{\"moduleId\":\"");
        buf.p(bytes(LibString.toHexString(uint256(rec.moduleId), 32)));
        buf.p("\",\"name\":\"");
        buf.p(bytes(JsonEscape.escapeJson(rec.namespace)));
        buf.p("/");
        buf.p(bytes(JsonEscape.escapeJson(rec.slug)));
        buf.p("\",\"version\":");
        buf.p(bytes(LibString.toString(rec.version)));
        buf.p(",\"kind\":\"");
        buf.p(bytes(_kindName(rec.kind)));
        buf.p("\",\"label\":\"");
        buf.p(bytes(JsonEscape.escapeJson(rec.label)));
        buf.p("\",\"entry\":\"");
        buf.p(bytes(JsonEscape.escapeJson(rec.entrySpecifier)));
        buf.p("\",\"official\":");
        buf.p(rec.official ? bytes("true") : bytes("false"));
        buf.p(",\"extension\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(rec.extension)));
        buf.p("\",\"configJson\":\"");
        buf.p(bytes(JsonEscape.escapeJson(cfg)));
        buf.p("\"}");
    }

    function _appendImportSpecifiers(
        DynamicBufferLib.DynamicBuffer memory buf,
        AppViewState memory st,
        bool withDotSlash
    ) internal pure {
        bytes32[] memory seenSpecs = new bytes32[](st.totalImports);
        uint256 seenCount = 0;
        for (uint256 i = 0; i < st.records.length; i++) {
            seenCount = _appendImports(
                buf,
                st.records[i].imports,
                seenSpecs,
                seenCount,
                withDotSlash
            );
        }
        if (st.hasImplicitAdmin) {
            _appendImports(
                buf,
                st.adminRec.imports,
                seenSpecs,
                seenCount,
                withDotSlash
            );
        }
    }

    function _appendImports(
        DynamicBufferLib.DynamicBuffer memory buf,
        ImportEntry[] memory entries,
        bytes32[] memory seenSpecs,
        uint256 seenCount,
        bool withDotSlash
    ) internal pure returns (uint256) {
        for (uint256 j = 0; j < entries.length; j++) {
            bytes32 specHash = keccak256(bytes(entries[j].specifier));
            bool already = false;
            for (uint256 k = 0; k < seenCount; k++) {
                if (seenSpecs[k] == specHash) {
                    already = true;
                    break;
                }
            }
            if (!already) {
                if (seenCount > 0) buf.p(",");
                seenSpecs[seenCount++] = specHash;
                buf.p("\"");
                buf.p(bytes(JsonEscape.escapeJson(entries[j].specifier)));
                buf.p(withDotSlash ? bytes("\":\"./") : bytes("\":\""));
                buf.p(bytes(JsonEscape.escapeJson(entries[j].routePath)));
                buf.p("\"");
            }
        }
        return seenCount;
    }

    function _appendUniqueAssetsJson(
        DynamicBufferLib.DynamicBuffer memory buf,
        AppViewState memory st
    ) internal view {
        bytes32[] memory seenPaths = new bytes32[](st.totalAssets);
        uint256 seenCount = 0;
        for (uint256 i = 0; i < st.records.length; i++) {
            seenCount = _appendAssetList(buf, st.records[i].assets, seenPaths, seenCount);
        }
        if (st.hasImplicitAdmin) {
            _appendAssetList(buf, st.adminRec.assets, seenPaths, seenCount);
        }
    }

    function _appendAssetList(
        DynamicBufferLib.DynamicBuffer memory buf,
        AssetRef[] memory assets,
        bytes32[] memory seenPaths,
        uint256 seenCount
    ) internal view returns (uint256) {
        for (uint256 a = 0; a < assets.length; a++) {
            bytes32 pathHash = keccak256(bytes(assets[a].routePath));
            bool already = false;
            for (uint256 k = 0; k < seenCount; k++) {
                if (seenPaths[k] == pathHash) {
                    already = true;
                    break;
                }
            }
            if (!already) {
                if (seenCount > 0) buf.p(",");
                seenPaths[seenCount++] = pathHash;
                bytes32 contentSha = sha256(
                    SSTORE2ChunkReader.readBytes(assets[a].pointers)
                );
                buf.p("{\"path\":\"");
                buf.p(bytes(JsonEscape.escapeJson(assets[a].routePath)));
                buf.p("\",\"type\":\"");
                buf.p(bytes(JsonEscape.escapeJson(assets[a].contentType)));
                buf.p("\",\"gz\":");
                buf.p(assets[a].gzipped ? bytes("true") : bytes("false"));
                buf.p(",\"sha256\":\"");
                buf.p(bytes(LibString.toHexStringNoPrefix(uint256(contentSha), 32)));
                buf.p("\"}");
            }
        }
        return seenCount;
    }

    function _kindName(ModuleKind kind) internal pure returns (string memory) {
        if (kind == ModuleKind.Kernel) return "kernel";
        if (kind == ModuleKind.Service) return "service";
        return "tab";
    }
}

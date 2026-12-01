// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {DynamicBufferLib} from "solady/utils/DynamicBufferLib.sol";
import {LibString} from "solady/utils/LibString.sol";
import {IFileStore} from "ethfs/IFileStore.sol";
import {IERC5219, KeyValue} from "./interfaces/IERC5219.sol";
import {IModuleExtension} from "./interfaces/IModuleExtension.sol";
import {ModuleRegistry} from "./ModuleRegistry.sol";
import {
    AssetRef,
    ImportEntry,
    ModuleConfigInput,
    ModuleKind,
    ModuleRecord,
    ModuleRef
} from "./types/ModuleTypes.sol";
import {JsonEscape} from "./utils/JsonEscape.sol";

/// @title ModulethApp — Composable ERC-5219 on-chain web app instance backed by EthFS
contract ModulethApp is IERC5219 {
    using DynamicBufferLib for DynamicBufferLib.DynamicBuffer;

    bytes32 public constant ADMIN_MODULE_ID = keccak256("official/admin");

    address public immutable registry;
    address public immutable fileStore;

    bool private _initialized;
    address public owner;
    bool public frozen;
    string public appTitle;

    ModuleRef[] internal _activeModules;
    mapping(bytes32 moduleId => string configJson) public moduleConfigs;

    event AppInitialized(address indexed owner, string title, uint256 moduleCount);
    event ModulesUpdated(uint256 moduleCount);
    event ModuleConfigUpdated(bytes32 indexed moduleId, string configJson);
    event TitleUpdated(string newTitle);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event AppFrozen();

    error AlreadyInitialized();
    error Unauthorized();
    error AppIsFrozen();
    error InvalidOwner();
    error ModuleNotInstalled(bytes32 moduleId);

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier whenNotFrozen() {
        if (frozen) revert AppIsFrozen();
        _;
    }

    constructor(address _registry, address _fileStore) {
        registry = _registry;
        fileStore = _fileStore;
        _initialized = true; // Lock implementation contract
    }

    function initialize(
        address initialOwner,
        string calldata title,
        ModuleRef[] calldata initialModules,
        ModuleConfigInput[] calldata initialConfigs
    ) external {
        if (_initialized) revert AlreadyInitialized();
        if (initialOwner == address(0)) revert InvalidOwner();
        _initialized = true;

        owner = initialOwner;
        appTitle = title;

        ModuleRecord[] memory records = ModuleRegistry(registry).validateComposition(initialModules);

        for (uint256 i = 0; i < initialConfigs.length; i++) {
            moduleConfigs[initialConfigs[i].moduleId] = initialConfigs[i].configJson;
        }

        for (uint256 i = 0; i < initialModules.length; i++) {
            _activeModules.push(initialModules[i]);
            address ext = records[i].extension;
            if (ext != address(0)) {
                bytes memory extData = _findExtensionData(records[i].moduleId, initialConfigs);
                IModuleExtension(ext).onInstall(extData);
            }
        }

        emit AppInitialized(initialOwner, title, initialModules.length);
    }

    function getActiveModules() external view returns (ModuleRef[] memory) {
        return _activeModules;
    }

    function setModules(
        ModuleRef[] calldata nextModules,
        ModuleConfigInput[] calldata configs
    ) external onlyOwner whenNotFrozen {
        ModuleRegistry reg = ModuleRegistry(registry);
        ModuleRecord[] memory nextRecords = reg.validateComposition(nextModules);

        ModuleRef[] memory prevModules = _activeModules;

        // Uninstall removed stateful module extensions (best-effort call so broken extensions cannot brick removal)
        for (uint256 i = 0; i < prevModules.length; i++) {
            if (!_containsModule(nextModules, prevModules[i].moduleId)) {
                ModuleRecord memory oldRec = reg.getModuleVersion(
                    prevModules[i].moduleId,
                    prevModules[i].version
                );
                if (oldRec.extension != address(0)) {
                    (bool ok, ) = oldRec.extension.call(
                        abi.encodeCall(IModuleExtension.onUninstall, ())
                    );
                    ok;
                }
            }
        }

        for (uint256 i = 0; i < configs.length; i++) {
            moduleConfigs[configs[i].moduleId] = configs[i].configJson;
            emit ModuleConfigUpdated(configs[i].moduleId, configs[i].configJson);
        }

        delete _activeModules;
        for (uint256 i = 0; i < nextModules.length; i++) {
            _activeModules.push(nextModules[i]);
            address ext = nextRecords[i].extension;
            if (ext != address(0)) {
                bytes memory extData = _findExtensionData(nextRecords[i].moduleId, configs);
                bool wasInstalled = _containsModuleMem(prevModules, nextRecords[i].moduleId);
                if (!wasInstalled) {
                    IModuleExtension(ext).onInstall(extData);
                } else if (extData.length > 0) {
                    IModuleExtension(ext).onConfigure(extData);
                }
            }
        }

        emit ModulesUpdated(nextModules.length);
    }

    function setModuleConfig(
        bytes32 moduleId,
        string calldata configJson,
        bytes calldata extensionData
    ) external onlyOwner whenNotFrozen {
        (bool installed, uint32 ver) = _getInstalledVersion(moduleId);
        if (!installed) revert ModuleNotInstalled(moduleId);

        moduleConfigs[moduleId] = configJson;
        ModuleRecord memory rec = ModuleRegistry(registry).getModuleVersion(moduleId, ver);
        if (rec.extension != address(0) && extensionData.length > 0) {
            IModuleExtension(rec.extension).onConfigure(extensionData);
        }
        emit ModuleConfigUpdated(moduleId, configJson);
    }

    function setTitle(string calldata newTitle) external onlyOwner whenNotFrozen {
        appTitle = newTitle;
        emit TitleUpdated(newTitle);
    }

    function transferOwnership(address newOwner) external onlyOwner whenNotFrozen {
        if (newOwner == address(0)) revert InvalidOwner();
        address prev = owner;
        owner = newOwner;
        emit OwnershipTransferred(prev, newOwner);
    }

    /// @notice Permanently locks modules, configs, title, and ownership forever
    function freeze() external onlyOwner whenNotFrozen {
        frozen = true;
        emit AppFrozen();
    }

    /*//////////////////////////////////////////////////////////////
                       ERC-5219 / ERC-6944 SERVER
    //////////////////////////////////////////////////////////////*/

    function resolveMode() external pure override returns (bytes32) {
        return "5219";
    }

    function request(
        string[] memory resource,
        KeyValue[] memory /* params */
    )
        external
        view
        override
        returns (uint16 statusCode, string memory body, KeyValue[] memory headers)
    {
        if (
            resource.length == 0 ||
            (resource.length == 1 &&
                (bytes(resource[0]).length == 0 || _eq(resource[0], "index.html")))
        ) {
            headers = new KeyValue[](1);
            headers[0] = KeyValue("Content-Type", "text/html; charset=utf-8");
            return (200, _renderIndexHtml(), headers);
        }

        string memory reqPath = _joinPath(resource);
        (bool found, AssetRef memory asset) = _findAsset(reqPath);
        if (found) {
            body = IFileStore(fileStore).getFile(asset.ethfsFilename).read();
            if (asset.gzipped) {
                headers = new KeyValue[](3);
                headers[0] = KeyValue("Content-Type", asset.contentType);
                headers[1] = KeyValue("Content-Encoding", "gzip");
                headers[2] = KeyValue("Cache-Control", "public, max-age=31536000, immutable");
            } else {
                headers = new KeyValue[](2);
                headers[0] = KeyValue("Content-Type", asset.contentType);
                headers[1] = KeyValue("Cache-Control", "public, max-age=31536000, immutable");
            }
            return (200, body, headers);
        }

        // Manifest lookup: "manifests/<namespace>/<slug>.json" for active modules
        (bool foundManifest, string memory manifestFile) = _findManifest(reqPath);
        if (foundManifest) {
            body = IFileStore(fileStore).getFile(manifestFile).read();
            headers = new KeyValue[](2);
            headers[0] = KeyValue("Content-Type", "application/json; charset=utf-8");
            headers[1] = KeyValue("Cache-Control", "public, max-age=31536000, immutable");
            return (200, body, headers);
        }

        headers = new KeyValue[](1);
        headers[0] = KeyValue("Content-Type", "text/plain; charset=utf-8");
        return (404, "Not Found", headers);
    }

    function _renderIndexHtml() internal view returns (string memory) {
        ModuleRegistry reg = ModuleRegistry(registry);
        uint256 len = _activeModules.length;
        ModuleRecord[] memory records = new ModuleRecord[](len);
        uint256 totalImports = 0;
        string memory kernelEntry = "@moduleth/core";

        for (uint256 i = 0; i < len; i++) {
            records[i] = reg.getModuleVersion(_activeModules[i].moduleId, _activeModules[i].version);
            totalImports += records[i].imports.length;
            if (records[i].kind == ModuleKind.Kernel && bytes(records[i].entrySpecifier).length > 0) {
                kernelEntry = records[i].entrySpecifier;
            }
        }

        bool hasImplicitAdmin = false;
        ModuleRecord memory adminRec;
        if (!frozen && !_containsModuleMem(_activeModules, ADMIN_MODULE_ID)) {
            uint32 adminVer = reg.latestVersion(ADMIN_MODULE_ID);
            if (adminVer > 0) {
                hasImplicitAdmin = true;
                adminRec = reg.getModuleVersion(ADMIN_MODULE_ID, adminVer);
                totalImports += adminRec.imports.length;
            }
        }

        DynamicBufferLib.DynamicBuffer memory buf;
        buf.p("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"/>");
        buf.p("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>");
        buf.p("<title>");
        buf.p(bytes(JsonEscape.escapeHtml(appTitle)));
        buf.p("</title>");
        buf.p(
            "<style>:root{color-scheme:dark light;--bg:#0b0d12;--panel:#131722;--border:#232a3b;--text:#e8ecf4;--muted:#8b95ab;--accent:#5b8cff}html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}#app{height:100%}</style>"
        );

        // 1. Dynamic ES Importmap
        buf.p("<script type=\"importmap\">{\"imports\":{");
        bytes32[] memory seenSpecs = new bytes32[](totalImports);
        uint256 seenCount = 0;
        for (uint256 i = 0; i < len; i++) {
            seenCount = _appendImports(buf, records[i].imports, seenSpecs, seenCount);
        }
        if (hasImplicitAdmin) {
            seenCount = _appendImports(buf, adminRec.imports, seenSpecs, seenCount);
        }
        buf.p("}}</script>");

        // 2. Canonical On-Chain Boot Payload
        buf.p("<script id=\"moduleth-boot\" type=\"application/json\">{");
        buf.p("\"chainId\":");
        buf.p(bytes(LibString.toString(block.chainid)));
        buf.p(",\"appAddress\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(address(this))));
        buf.p("\",\"registryAddress\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(registry)));
        buf.p("\",\"fileStoreAddress\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(fileStore)));
        buf.p("\",\"appTitle\":\"");
        buf.p(bytes(JsonEscape.escapeJson(appTitle)));
        buf.p("\",\"owner\":\"");
        buf.p(bytes(LibString.toHexStringChecksummed(owner)));
        buf.p("\",\"frozen\":");
        buf.p(frozen ? bytes("true") : bytes("false"));
        if (hasImplicitAdmin && bytes(adminRec.entrySpecifier).length > 0) {
            buf.p(",\"adminEntry\":\"");
            buf.p(bytes(JsonEscape.escapeJson(adminRec.entrySpecifier)));
            buf.p("\"");
        }
        buf.p(",\"modules\":[");
        for (uint256 i = 0; i < len; i++) {
            if (i > 0) buf.p(",");
            _appendModuleBootJson(buf, records[i], moduleConfigs[records[i].moduleId]);
        }
        buf.p("]}</script>");

        // 3. Kernel Entrypoint
        buf.p("</head><body><div id=\"app\"></div><script type=\"module\">import \"");
        buf.p(bytes(JsonEscape.escapeJson(kernelEntry)));
        buf.p("\";</script></body></html>");

        return string(buf.data);
    }

    function _appendModuleBootJson(
        DynamicBufferLib.DynamicBuffer memory buf,
        ModuleRecord memory rec,
        string memory cfg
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

    function _appendImports(
        DynamicBufferLib.DynamicBuffer memory buf,
        ImportEntry[] memory entries,
        bytes32[] memory seenSpecs,
        uint256 seenCount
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
                buf.p("\":\"./");
                buf.p(bytes(JsonEscape.escapeJson(entries[j].routePath)));
                buf.p("\"");
            }
        }
        return seenCount;
    }

    function _findAsset(string memory reqPath) internal view returns (bool, AssetRef memory) {
        ModuleRegistry reg = ModuleRegistry(registry);
        bytes32 targetHash = keccak256(bytes(reqPath));

        for (uint256 i = 0; i < _activeModules.length; i++) {
            ModuleRecord memory rec = reg.getModuleVersion(
                _activeModules[i].moduleId,
                _activeModules[i].version
            );
            for (uint256 a = 0; a < rec.assets.length; a++) {
                if (keccak256(bytes(rec.assets[a].routePath)) == targetHash) {
                    return (true, rec.assets[a]);
                }
            }
        }

        if (!frozen && !_containsModuleMem(_activeModules, ADMIN_MODULE_ID)) {
            uint32 adminVer = reg.latestVersion(ADMIN_MODULE_ID);
            if (adminVer > 0) {
                ModuleRecord memory adminRec = reg.getModuleVersion(ADMIN_MODULE_ID, adminVer);
                for (uint256 a = 0; a < adminRec.assets.length; a++) {
                    if (keccak256(bytes(adminRec.assets[a].routePath)) == targetHash) {
                        return (true, adminRec.assets[a]);
                    }
                }
            }
        }

        AssetRef memory empty;
        return (false, empty);
    }

    function _findManifest(string memory reqPath) internal view returns (bool, string memory) {
        ModuleRegistry reg = ModuleRegistry(registry);
        bytes32 targetHash = keccak256(bytes(reqPath));
        for (uint256 i = 0; i < _activeModules.length; i++) {
            ModuleRecord memory rec = reg.getModuleVersion(
                _activeModules[i].moduleId,
                _activeModules[i].version
            );
            if (bytes(rec.manifestEthfsFile).length > 0) {
                string memory expected = string.concat(
                    "manifests/",
                    rec.namespace,
                    "/",
                    rec.slug,
                    ".json"
                );
                if (keccak256(bytes(expected)) == targetHash) {
                    return (true, rec.manifestEthfsFile);
                }
            }
        }
        return (false, "");
    }

    function _joinPath(string[] memory segments) internal pure returns (string memory) {
        DynamicBufferLib.DynamicBuffer memory buf;
        bool first = true;
        for (uint256 i = 0; i < segments.length; i++) {
            if (bytes(segments[i]).length == 0) continue;
            if (!first) buf.p("/");
            buf.p(bytes(segments[i]));
            first = false;
        }
        return string(buf.data);
    }

    function _kindName(ModuleKind kind) internal pure returns (string memory) {
        if (kind == ModuleKind.Kernel) return "kernel";
        if (kind == ModuleKind.Service) return "service";
        return "tab";
    }

    function _getInstalledVersion(bytes32 moduleId) internal view returns (bool, uint32) {
        for (uint256 i = 0; i < _activeModules.length; i++) {
            if (_activeModules[i].moduleId == moduleId) {
                return (true, _activeModules[i].version);
            }
        }
        return (false, 0);
    }

    function _containsModule(
        ModuleRef[] calldata list,
        bytes32 moduleId
    ) internal pure returns (bool) {
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i].moduleId == moduleId) return true;
        }
        return false;
    }

    function _containsModuleMem(
        ModuleRef[] memory list,
        bytes32 moduleId
    ) internal pure returns (bool) {
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i].moduleId == moduleId) return true;
        }
        return false;
    }

    function _findExtensionData(
        bytes32 moduleId,
        ModuleConfigInput[] calldata configs
    ) internal pure returns (bytes memory) {
        for (uint256 i = 0; i < configs.length; i++) {
            if (configs[i].moduleId == moduleId) {
                return configs[i].extensionData;
            }
        }
        return "";
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}

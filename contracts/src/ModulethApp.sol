// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {DynamicBufferLib} from "solady/utils/DynamicBufferLib.sol";
import {IERC5219, KeyValue} from "./interfaces/IERC5219.sol";
import {IERC8244} from "./interfaces/IERC8244.sol";
import {IModuleExtension} from "./interfaces/IModuleExtension.sol";
import {ModuleRegistry} from "./ModuleRegistry.sol";
import {ModulethRenderer} from "./ModulethRenderer.sol";
import {
    AssetRef,
    ModuleConfigInput,
    ModuleRecord,
    ModuleRef
} from "./types/ModuleTypes.sol";
import {SSTORE2ChunkReader} from "./utils/SSTORE2ChunkReader.sol";

/// @title ModulethApp — Composable ERC-5219 & ERC-8244 on-chain web app instance backed by SSTORE2 chunks
contract ModulethApp is IERC5219, IERC8244 {
    using DynamicBufferLib for DynamicBufferLib.DynamicBuffer;

    bytes32 public constant ADMIN_MODULE_ID = keccak256("official/admin");
    /// @notice Maximum `appTitle` length in bytes (bounds the gas of every page that renders titles)
    uint256 public constant MAX_TITLE_LENGTH = 128;
    /// @dev Fixed gas stipend for the best-effort `IModuleExtension.onUninstall` hook
    uint256 internal constant UNINSTALL_GAS_STIPEND = 200_000;

    address public immutable registry;
    address public immutable renderer;

    bool private _initialized;
    address public owner;
    bool public frozen;
    string public appTitle;

    ModuleRef[] internal _activeModules;
    mapping(bytes32 moduleId => string configJson) public moduleConfigs;

    event AppInitialized(address indexed owner, string title, uint256 moduleCount, bool frozen);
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
    error AssetNotFound(string routePath);
    error TitleTooLong(uint256 length);

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier whenNotFrozen() {
        if (frozen) revert AppIsFrozen();
        _;
    }

    constructor(address _registry, address _renderer) {
        registry = _registry;
        renderer = _renderer;
        _initialized = true; // Lock implementation contract
    }

    function initialize(
        address initialOwner,
        string calldata title,
        ModuleRef[] calldata initialModules,
        ModuleConfigInput[] calldata initialConfigs,
        bool initialFrozen
    ) external {
        if (_initialized) revert AlreadyInitialized();
        if (!initialFrozen && initialOwner == address(0)) revert InvalidOwner();
        _checkTitle(title);
        _initialized = true;

        owner = initialOwner;
        appTitle = title;

        ModuleRecord[] memory records = ModuleRegistry(registry).validateComposition(initialModules);

        for (uint256 i = 0; i < initialConfigs.length; i++) {
            bytes32 cfgModuleId = initialConfigs[i].moduleId;
            if (!_containsModule(initialModules, cfgModuleId)) revert ModuleNotInstalled(cfgModuleId);
            moduleConfigs[cfgModuleId] = initialConfigs[i].configJson;
        }

        for (uint256 i = 0; i < initialModules.length; i++) {
            _activeModules.push(initialModules[i]);
        }

        for (uint256 i = 0; i < records.length; i++) {
            address ext = records[i].extension;
            if (ext != address(0)) {
                bytes memory extData = _findExtensionData(records[i].moduleId, initialConfigs);
                if (!_containsExtensionBefore(records, i, ext)) {
                    IModuleExtension(ext).onInstall(extData);
                } else if (extData.length > 0) {
                    IModuleExtension(ext).onConfigure(extData);
                }
            }
        }

        if (initialFrozen) {
            frozen = true;
            emit AppFrozen();
        }

        emit AppInitialized(initialOwner, title, initialModules.length, initialFrozen);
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
        address[] memory prevExtensions = new address[](prevModules.length);
        for (uint256 i = 0; i < prevModules.length; i++) {
            prevExtensions[i] = reg
                .getModuleVersion(prevModules[i].moduleId, prevModules[i].version)
                .extension;
        }

        // Uninstall removed stateful module extensions (best-effort call so broken extensions cannot brick removal)
        for (uint256 i = 0; i < prevExtensions.length; i++) {
            address oldExt = prevExtensions[i];
            if (
                oldExt != address(0) &&
                !_containsAddressBefore(prevExtensions, i, oldExt) &&
                !_containsExtensionBefore(nextRecords, nextRecords.length, oldExt)
            ) {
                _tryUninstall(oldExt);
            }
        }

        for (uint256 i = 0; i < configs.length; i++) {
            bytes32 cfgModuleId = configs[i].moduleId;
            if (!_containsModule(nextModules, cfgModuleId)) revert ModuleNotInstalled(cfgModuleId);
            moduleConfigs[cfgModuleId] = configs[i].configJson;
            emit ModuleConfigUpdated(cfgModuleId, configs[i].configJson);
        }

        // Clear configs of removed modules so a later re-add starts from a clean config
        for (uint256 i = 0; i < prevModules.length; i++) {
            bytes32 prevId = prevModules[i].moduleId;
            if (!_containsModule(nextModules, prevId) && bytes(moduleConfigs[prevId]).length > 0) {
                delete moduleConfigs[prevId];
                emit ModuleConfigUpdated(prevId, "");
            }
        }

        delete _activeModules;
        for (uint256 i = 0; i < nextModules.length; i++) {
            _activeModules.push(nextModules[i]);
        }

        for (uint256 i = 0; i < nextRecords.length; i++) {
            address ext = nextRecords[i].extension;
            if (ext != address(0)) {
                bytes memory extData = _findExtensionData(nextRecords[i].moduleId, configs);
                bool wasInstalled = _containsAddressBefore(
                    prevExtensions,
                    prevExtensions.length,
                    ext
                ) || _containsExtensionBefore(nextRecords, i, ext);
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
        _checkTitle(newTitle);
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

    /// @notice Atomically renounces ownership to address(0) and freezes the app permanently
    function renounceAndFreeze() external onlyOwner whenNotFrozen {
        address prev = owner;
        owner = address(0);
        frozen = true;
        emit OwnershipTransferred(prev, address(0));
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
            (string memory indexHtml, string memory httpCsp) = ModulethRenderer(renderer)
                .renderIndex(_buildRenderInput());
            headers = new KeyValue[](2);
            headers[0] = KeyValue("Content-Type", "text/html; charset=utf-8");
            headers[1] = KeyValue("Content-Security-Policy", httpCsp);
            return (200, indexHtml, headers);
        }

        string memory reqPath = _joinPath(resource);
        (bool found, AssetRef memory asset) = _findAsset(reqPath);
        if (found) {
            body = SSTORE2ChunkReader.readString(asset.pointers);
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
        (bool foundManifest, address[] memory manifestPointers) = _findManifest(reqPath);
        if (foundManifest) {
            body = SSTORE2ChunkReader.readString(manifestPointers);
            headers = new KeyValue[](2);
            headers[0] = KeyValue("Content-Type", "application/json; charset=utf-8");
            headers[1] = KeyValue("Cache-Control", "public, max-age=31536000, immutable");
            return (200, body, headers);
        }

        headers = new KeyValue[](1);
        headers[0] = KeyValue("Content-Type", "text/plain; charset=utf-8");
        return (404, "Not Found", headers);
    }

    /*//////////////////////////////////////////////////////////////
              ERC-8244 DIRECT CONTRACT HTML & ASSET VIEW
    //////////////////////////////////////////////////////////////*/

    function html() external view override returns (string memory) {
        return ModulethRenderer(renderer).renderStandalone(_buildRenderInput());
    }

    /// @notice Binary-safe raw SSTORE2 asset reader used by the standalone ERC-8244 `html()` bootstrapper (`0xf494a84a`)
    function rawAsset(string calldata routePath) external view returns (bytes memory) {
        (bool found, AssetRef memory asset) = _findAsset(routePath);
        if (!found) revert AssetNotFound(routePath);
        return SSTORE2ChunkReader.readBytes(asset.pointers);
    }

    /*//////////////////////////////////////////////////////////////
                            INTERNAL HELPERS
    //////////////////////////////////////////////////////////////*/

    function _buildRenderInput() internal view returns (ModulethRenderer.RenderInput memory inp) {
        uint256 len = _activeModules.length;
        string[] memory cfgs = new string[](len);
        for (uint256 i = 0; i < len; i++) {
            cfgs[i] = moduleConfigs[_activeModules[i].moduleId];
        }
        inp = ModulethRenderer.RenderInput({
            appAddress: address(this),
            owner: owner,
            frozen: frozen,
            appTitle: appTitle,
            activeModules: _activeModules,
            moduleConfigs: cfgs
        });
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

    function _findManifest(string memory reqPath) internal view returns (bool, address[] memory) {
        ModuleRegistry reg = ModuleRegistry(registry);
        bytes32 targetHash = keccak256(bytes(reqPath));
        for (uint256 i = 0; i < _activeModules.length; i++) {
            ModuleRecord memory rec = reg.getModuleVersion(
                _activeModules[i].moduleId,
                _activeModules[i].version
            );
            if (rec.manifestPointers.length > 0) {
                string memory expected = string.concat(
                    "manifests/",
                    rec.namespace,
                    "/",
                    rec.slug,
                    ".json"
                );
                if (keccak256(bytes(expected)) == targetHash) {
                    return (true, rec.manifestPointers);
                }
            }
        }
        return (false, new address[](0));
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

    function _checkTitle(string calldata title) internal pure {
        uint256 len = bytes(title).length;
        if (len > MAX_TITLE_LENGTH) revert TitleTooLong(len);
    }

    /// @dev Calls `onUninstall()` with a fixed gas stipend and copies no return data, so an extension can
    ///      neither burn the caller's gas nor return a huge payload whose memory copy reverts `setModules`.
    function _tryUninstall(address ext) internal {
        bytes4 selector = IModuleExtension.onUninstall.selector;
        assembly ("memory-safe") {
            mstore(0x00, selector)
            pop(call(UNINSTALL_GAS_STIPEND, ext, 0, 0x00, 0x04, 0x00, 0x00))
        }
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

    function _getInstalledVersion(bytes32 moduleId) internal view returns (bool, uint32) {
        for (uint256 i = 0; i < _activeModules.length; i++) {
            if (_activeModules[i].moduleId == moduleId) {
                return (true, _activeModules[i].version);
            }
        }
        return (false, 0);
    }

    function _containsAddressBefore(
        address[] memory list,
        uint256 endExclusive,
        address target
    ) internal pure returns (bool) {
        for (uint256 i = 0; i < endExclusive; i++) {
            if (list[i] == target) return true;
        }
        return false;
    }

    function _containsExtensionBefore(
        ModuleRecord[] memory records,
        uint256 endExclusive,
        address target
    ) internal pure returns (bool) {
        for (uint256 i = 0; i < endExclusive; i++) {
            if (records[i].extension == target) return true;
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

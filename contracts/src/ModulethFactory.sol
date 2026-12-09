// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "solady/auth/Ownable.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {LibString} from "solady/utils/LibString.sol";
import {DynamicBufferLib} from "solady/utils/DynamicBufferLib.sol";
import {SSTORE2} from "solady/utils/SSTORE2.sol";
import {IERC5219, KeyValue} from "./interfaces/IERC5219.sol";
import {IERC8244} from "./interfaces/IERC8244.sol";
import {ModuleRegistry} from "./ModuleRegistry.sol";
import {ModulethApp} from "./ModulethApp.sol";
import {AssetRef, ModuleConfigInput, ModuleRef} from "./types/ModuleTypes.sol";
import {SSTORE2ChunkReader} from "./utils/SSTORE2ChunkReader.sol";

/// @title ModulethFactory — Open template catalog, CREATE2 EIP-1167 app spawner, and ERC-5219/8244 Launchpad server
contract ModulethFactory is Ownable, IERC5219, IERC8244 {
    using DynamicBufferLib for DynamicBufferLib.DynamicBuffer;

    struct TemplateInput {
        string slug;
        string title;
        string description;
        ModuleRef[] baseModules;
        ModuleConfigInput[] defaultConfigs;
    }

    struct TemplateRecord {
        uint256 templateId;
        string slug;
        string title;
        string description;
        address creator;
        bool official;
        uint64 createdAt;
        ModuleRef[] baseModules;
        ModuleConfigInput[] defaultConfigs;
    }

    struct AppInfo {
        address app;
        address creator;
        uint256 templateId;
        string initialTitle;
        uint64 createdAt;
        bool frozenAtCreation;
    }

    address public immutable registry;
    address public immutable appImplementation;

    address[] internal _templatePointers;
    AppInfo[] internal _allApps;
    mapping(address owner => address[]) internal _appsByCreator;

    // Optional on-chain SSTORE2 Launchpad assets for web3://<factory>/
    address[] internal _launchpadIndexPointers;
    bool public launchpadIndexGzipped;
    AssetRef[] internal _launchpadAssets;

    event TemplateCreated(
        uint256 indexed templateId,
        string slug,
        string title,
        address indexed creator,
        bool official
    );
    event AppCreated(
        address indexed app,
        address indexed owner,
        uint256 indexed templateId,
        string title,
        bool frozenAtCreation
    );
    event LaunchpadAssetsUpdated(uint256 indexChunkCount, uint256 assetCount);

    error TemplateNotFound(uint256 templateId);
    error ModuleNotInTemplate(bytes32 moduleId);

    constructor(
        address _registry,
        address _appImplementation,
        address _initialOwner
    ) {
        registry = _registry;
        appImplementation = _appImplementation;
        _initializeOwner(_initialOwner);
    }

    function createTemplate(
        TemplateInput calldata input
    ) external returns (uint256 templateId) {
        ModuleRegistry(registry).validateComposition(input.baseModules);
        // Default configs must target template modules, or every createApp from this template would revert
        for (uint256 i = 0; i < input.defaultConfigs.length; i++) {
            bytes32 cfgModuleId = input.defaultConfigs[i].moduleId;
            bool found = false;
            for (uint256 j = 0; j < input.baseModules.length; j++) {
                if (input.baseModules[j].moduleId == cfgModuleId) {
                    found = true;
                    break;
                }
            }
            if (!found) revert ModuleNotInTemplate(cfgModuleId);
        }

        templateId = _templatePointers.length;
        bool isOfficial = (msg.sender == owner());

        TemplateRecord memory record = TemplateRecord({
            templateId: templateId,
            slug: input.slug,
            title: input.title,
            description: input.description,
            creator: msg.sender,
            official: isOfficial,
            createdAt: uint64(block.timestamp),
            baseModules: input.baseModules,
            defaultConfigs: input.defaultConfigs
        });

        _templatePointers.push(SSTORE2.write(abi.encode(record)));
        emit TemplateCreated(templateId, input.slug, input.title, msg.sender, isOfficial);
    }

    function getTemplate(uint256 templateId) public view returns (TemplateRecord memory) {
        if (templateId >= _templatePointers.length) revert TemplateNotFound(templateId);
        return abi.decode(SSTORE2.read(_templatePointers[templateId]), (TemplateRecord));
    }

    function totalTemplates() external view returns (uint256) {
        return _templatePointers.length;
    }

    function getTemplates(
        uint256 offset,
        uint256 limit
    ) external view returns (TemplateRecord[] memory out) {
        uint256 total = _templatePointers.length;
        if (offset >= total || limit == 0) return new TemplateRecord[](0);
        uint256 end = limit > total - offset ? total : offset + limit;
        out = new TemplateRecord[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            out[i - offset] = abi.decode(SSTORE2.read(_templatePointers[i]), (TemplateRecord));
        }
    }

    function predictAppAddress(address creator, bytes32 salt) external view returns (address) {
        bytes32 effectiveSalt = keccak256(abi.encode(creator, salt));
        return LibClone.predictDeterministicAddress(
            appImplementation,
            effectiveSalt,
            address(this)
        );
    }

    /// @notice Spawns an EIP-1167 ModulethApp clone from a template plus optional extra/override modules and configs
    function createApp(
        uint256 templateId,
        string calldata title,
        ModuleRef[] calldata extraModules,
        ModuleConfigInput[] calldata configOverrides,
        bytes32 salt,
        bool freezeOnCreate
    ) external returns (address app) {
        TemplateRecord memory tpl = getTemplate(templateId);
        ModuleRef[] memory mergedModules = _mergeModules(tpl.baseModules, extraModules);
        ModuleConfigInput[] memory mergedConfigs = _mergeConfigs(
            tpl.defaultConfigs,
            configOverrides
        );
        return
            _deployAndRecordApp(
                templateId,
                title,
                mergedModules,
                mergedConfigs,
                salt,
                freezeOnCreate
            );
    }

    /// @notice Spawns an EIP-1167 ModulethApp clone directly from an explicit module set without a template
    function createCustomApp(
        string calldata title,
        ModuleRef[] calldata modules,
        ModuleConfigInput[] calldata configs,
        bytes32 salt,
        bool freezeOnCreate
    ) external returns (address app) {
        return
            _deployAndRecordApp(
                type(uint256).max,
                title,
                modules,
                configs,
                salt,
                freezeOnCreate
            );
    }

    function _deployAndRecordApp(
        uint256 templateId,
        string calldata title,
        ModuleRef[] memory modules,
        ModuleConfigInput[] memory configs,
        bytes32 salt,
        bool freezeOnCreate
    ) internal returns (address app) {
        bytes32 effectiveSalt = keccak256(abi.encode(msg.sender, salt));
        app = LibClone.cloneDeterministic(appImplementation, effectiveSalt);
        ModulethApp(app).initialize(msg.sender, title, modules, configs, freezeOnCreate);

        _allApps.push(
            AppInfo({
                app: app,
                creator: msg.sender,
                templateId: templateId,
                initialTitle: title,
                createdAt: uint64(block.timestamp),
                frozenAtCreation: freezeOnCreate
            })
        );
        _appsByCreator[msg.sender].push(app);

        emit AppCreated(app, msg.sender, templateId, title, freezeOnCreate);
    }

    function totalApps() external view returns (uint256) {
        return _allApps.length;
    }

    function getApps(uint256 offset, uint256 limit) external view returns (AppInfo[] memory out) {
        uint256 total = _allApps.length;
        if (offset >= total || limit == 0) return new AppInfo[](0);
        uint256 end = limit > total - offset ? total : offset + limit;
        out = new AppInfo[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            out[i - offset] = _allApps[i];
        }
    }

    function getAppsByCreator(address creator) external view returns (address[] memory) {
        return _appsByCreator[creator];
    }

    /*//////////////////////////////////////////////////////////////
                     ON-CHAIN LAUNCHPAD (ERC-5219)
    //////////////////////////////////////////////////////////////*/

    function setLaunchpadAssets(
        address[] calldata indexPointers,
        bool indexGzipped,
        AssetRef[] calldata assets
    ) external onlyOwner {
        if (indexPointers.length > 0) {
            SSTORE2ChunkReader.validateOptionalPointers(indexPointers);
        }
        delete _launchpadIndexPointers;
        for (uint256 i = 0; i < indexPointers.length; i++) {
            _launchpadIndexPointers.push(indexPointers[i]);
        }
        delete _launchpadAssets;
        for (uint256 i = 0; i < assets.length; i++) {
            SSTORE2ChunkReader.validatePointers(assets[i].pointers);
            _launchpadAssets.push(assets[i]);
        }
        launchpadIndexGzipped = indexGzipped;
        emit LaunchpadAssetsUpdated(indexPointers.length, assets.length);
    }

    function getLaunchpadIndexPointers() external view returns (address[] memory) {
        return _launchpadIndexPointers;
    }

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
                (bytes(resource[0]).length == 0 ||
                    keccak256(bytes(resource[0])) == keccak256("index.html")))
        ) {
            if (_launchpadIndexPointers.length > 0) {
                body = SSTORE2ChunkReader.readString(_launchpadIndexPointers);
                if (launchpadIndexGzipped) {
                    headers = new KeyValue[](2);
                    headers[0] = KeyValue("Content-Type", "text/html; charset=utf-8");
                    headers[1] = KeyValue("Content-Encoding", "gzip");
                } else {
                    headers = new KeyValue[](1);
                    headers[0] = KeyValue("Content-Type", "text/html; charset=utf-8");
                }
                return (200, body, headers);
            }

            headers = new KeyValue[](1);
            headers[0] = KeyValue("Content-Type", "text/html; charset=utf-8");
            return (200, _renderFallbackLaunchpadHtml(), headers);
        }

        string memory reqPath = _joinPath(resource);
        bytes32 targetHash = keccak256(bytes(reqPath));
        for (uint256 i = 0; i < _launchpadAssets.length; i++) {
            if (keccak256(bytes(_launchpadAssets[i].routePath)) == targetHash) {
                AssetRef memory asset = _launchpadAssets[i];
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
        }

        headers = new KeyValue[](1);
        headers[0] = KeyValue("Content-Type", "text/plain; charset=utf-8");
        return (404, "Not Found", headers);
    }

    function html() external view override returns (string memory) {
        if (_launchpadIndexPointers.length > 0 && !launchpadIndexGzipped) {
            return SSTORE2ChunkReader.readString(_launchpadIndexPointers);
        }
        return _renderFallbackLaunchpadHtml();
    }

    function _renderFallbackLaunchpadHtml() internal view returns (string memory) {
        DynamicBufferLib.DynamicBuffer memory buf;
        buf.p("<!DOCTYPE html><html><head><meta charset=\"utf-8\"/><title>Moduleth Factory</title>");
        buf.p("<style>body{background:#0b0d12;color:#e8ecf4;font-family:system-ui,sans-serif;padding:2rem;max-width:720px;margin:0 auto}code{color:#5b8cff}</style></head><body>");
        buf.p("<h1>Moduleth Factory</h1><p>Factory: <code>");
        buf.p(bytes(LibString.toHexStringChecksummed(address(this))));
        buf.p("</code></p><p>Templates registered: <strong>");
        buf.p(bytes(LibString.toString(_templatePointers.length)));
        buf.p("</strong> | Spawned apps: <strong>");
        buf.p(bytes(LibString.toString(_allApps.length)));
        buf.p("</strong></p><ul>");
        uint256 start = _allApps.length > 50 ? _allApps.length - 50 : 0;
        for (uint256 i = start; i < _allApps.length; i++) {
            buf.p("<li>");
            buf.p(bytes(LibString.escapeHTML(_allApps[i].initialTitle)));
            buf.p(" &mdash; <code>");
            buf.p(bytes(LibString.toHexStringChecksummed(_allApps[i].app)));
            buf.p("</code></li>");
        }
        buf.p("</ul></body></html>");
        return string(buf.data);
    }

    function _mergeModules(
        ModuleRef[] memory base,
        ModuleRef[] calldata extra
    ) internal pure returns (ModuleRef[] memory out) {
        if (extra.length == 0) return base;
        ModuleRef[] memory temp = new ModuleRef[](base.length + extra.length);
        uint256 count = 0;

        for (uint256 i = 0; i < base.length; i++) {
            uint32 ver = base[i].version;
            for (uint256 j = 0; j < extra.length; j++) {
                if (extra[j].moduleId == base[i].moduleId) {
                    ver = extra[j].version;
                    break;
                }
            }
            temp[count++] = ModuleRef({moduleId: base[i].moduleId, version: ver});
        }

        for (uint256 j = 0; j < extra.length; j++) {
            bool inBase = false;
            for (uint256 i = 0; i < base.length; i++) {
                if (base[i].moduleId == extra[j].moduleId) {
                    inBase = true;
                    break;
                }
            }
            if (!inBase) {
                temp[count++] = extra[j];
            }
        }

        out = new ModuleRef[](count);
        for (uint256 k = 0; k < count; k++) {
            out[k] = temp[k];
        }
    }

    function _mergeConfigs(
        ModuleConfigInput[] memory defaults,
        ModuleConfigInput[] calldata overrides
    ) internal pure returns (ModuleConfigInput[] memory out) {
        if (overrides.length == 0) return defaults;
        ModuleConfigInput[] memory temp = new ModuleConfigInput[](
            defaults.length + overrides.length
        );
        uint256 count = 0;

        for (uint256 i = 0; i < defaults.length; i++) {
            ModuleConfigInput memory entry = defaults[i];
            for (uint256 j = 0; j < overrides.length; j++) {
                if (overrides[j].moduleId == defaults[i].moduleId) {
                    entry = overrides[j];
                    break;
                }
            }
            temp[count++] = entry;
        }

        for (uint256 j = 0; j < overrides.length; j++) {
            bool inDefaults = false;
            for (uint256 i = 0; i < defaults.length; i++) {
                if (defaults[i].moduleId == overrides[j].moduleId) {
                    inDefaults = true;
                    break;
                }
            }
            if (!inDefaults) {
                temp[count++] = overrides[j];
            }
        }

        out = new ModuleConfigInput[](count);
        for (uint256 k = 0; k < count; k++) {
            out[k] = temp[k];
        }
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
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "solady/auth/Ownable.sol";
import {SSTORE2} from "solady/utils/SSTORE2.sol";
import {
    AssetRef,
    ImportEntry,
    ModuleInput,
    ModuleKind,
    ModuleRecord,
    ModuleRef,
    ModuleSummary
} from "./types/ModuleTypes.sol";
import {SSTORE2ChunkReader} from "./utils/SSTORE2ChunkReader.sol";

/// @title ModuleRegistry — Append-only namespaced SSTORE2 module catalog & capability graph validator
contract ModuleRegistry is Ownable {
    bytes32 public constant OFFICIAL_NAMESPACE_HASH = keccak256("official");
    bytes32 public constant ADMIN_MODULE_ID = keccak256("official/admin");
    bytes32 public constant CAP_KERNEL = keccak256("kernel");

    mapping(bytes32 namespaceHash => address owner) public namespaceOwners;
    mapping(bytes32 moduleId => uint32 latestVer) public latestVersion;
    mapping(bytes32 moduleId => mapping(uint32 version => address sstore2Pointer)) public versionPointers;
    mapping(bytes32 moduleId => ModuleSummary summary) internal _summaries;
    bytes32[] public allModuleIds;

    event NamespaceClaimed(string namespace, address indexed owner);
    event NamespaceTransferred(string namespace, address indexed previousOwner, address indexed newOwner);
    event ModulePublished(
        bytes32 indexed moduleId,
        uint32 indexed version,
        string namespace,
        string slug,
        address indexed publisher,
        bool official
    );

    error InvalidIdentifier(string value);
    error NamespaceAlreadyClaimed(string namespace);
    error UnauthorizedNamespace(string namespace);
    error EmptyModuleList();
    error DuplicateModule(bytes32 moduleId);
    error ModuleVersionNotFound(bytes32 moduleId, uint32 version);
    error MissingKernelModule();
    error MissingCapability(bytes32 moduleId, bytes32 requiredCapability);

    constructor(address _initialOwner) {
        _initializeOwner(_initialOwner);
    }

    function computeModuleId(
        string memory namespace,
        string memory slug
    ) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(namespace, "/", slug));
    }

    function claimNamespace(string calldata namespace) external {
        _validateSlug(namespace);
        bytes32 nsHash = keccak256(bytes(namespace));
        if (nsHash == OFFICIAL_NAMESPACE_HASH || namespaceOwners[nsHash] != address(0)) {
            revert NamespaceAlreadyClaimed(namespace);
        }
        namespaceOwners[nsHash] = msg.sender;
        emit NamespaceClaimed(namespace, msg.sender);
    }

    function transferNamespace(string calldata namespace, address newOwner) external {
        bytes32 nsHash = keccak256(bytes(namespace));
        if (nsHash == OFFICIAL_NAMESPACE_HASH || namespaceOwners[nsHash] != msg.sender || newOwner == address(0)) {
            revert UnauthorizedNamespace(namespace);
        }
        namespaceOwners[nsHash] = newOwner;
        emit NamespaceTransferred(namespace, msg.sender, newOwner);
    }

    function publishModule(
        ModuleInput calldata input
    ) external returns (bytes32 moduleId, uint32 version) {
        _validateSlug(input.namespace);
        _validateSlug(input.slug);

        bytes32 nsHash = keccak256(bytes(input.namespace));
        bool isOfficial = (nsHash == OFFICIAL_NAMESPACE_HASH);
        if (isOfficial) {
            _checkOwner();
        } else {
            address nsOwner = namespaceOwners[nsHash];
            if (nsOwner == address(0)) {
                namespaceOwners[nsHash] = msg.sender;
                emit NamespaceClaimed(input.namespace, msg.sender);
            } else if (nsOwner != msg.sender) {
                revert UnauthorizedNamespace(input.namespace);
            }
        }

        for (uint256 i = 0; i < input.assets.length; i++) {
            SSTORE2ChunkReader.validatePointers(input.assets[i].pointers);
        }
        if (input.manifestPointers.length > 0) {
            SSTORE2ChunkReader.validateOptionalPointers(input.manifestPointers);
        }

        moduleId = computeModuleId(input.namespace, input.slug);
        version = ++latestVersion[moduleId];

        if (version == 1) {
            allModuleIds.push(moduleId);
        }

        ModuleRecord memory record = ModuleRecord({
            moduleId: moduleId,
            version: version,
            namespace: input.namespace,
            slug: input.slug,
            kind: input.kind,
            label: input.label,
            entrySpecifier: input.entrySpecifier,
            manifestPointers: input.manifestPointers,
            provides: input.provides,
            requires: input.requires,
            extension: input.extension,
            official: isOfficial,
            publisher: msg.sender,
            publishedAt: uint64(block.timestamp),
            assets: input.assets,
            imports: input.imports
        });

        versionPointers[moduleId][version] = SSTORE2.write(abi.encode(record));
        _summaries[moduleId] = ModuleSummary({
            moduleId: moduleId,
            namespace: input.namespace,
            slug: input.slug,
            label: input.label,
            latestKind: input.kind,
            latestVersion: version,
            official: isOfficial
        });

        emit ModulePublished(moduleId, version, input.namespace, input.slug, msg.sender, isOfficial);
    }

    function getModuleVersion(
        bytes32 moduleId,
        uint32 version
    ) public view returns (ModuleRecord memory record) {
        address ptr = versionPointers[moduleId][version];
        if (ptr == address(0)) {
            revert ModuleVersionNotFound(moduleId, version);
        }
        return abi.decode(SSTORE2.read(ptr), (ModuleRecord));
    }

    /// @notice Reads and concatenates the SSTORE2 JSON manifest for `(moduleId, version)` (or "" if none)
    function readModuleManifest(
        bytes32 moduleId,
        uint32 version
    ) external view returns (string memory) {
        ModuleRecord memory rec = getModuleVersion(moduleId, version);
        if (rec.manifestPointers.length == 0) return "";
        return SSTORE2ChunkReader.readString(rec.manifestPointers);
    }

    function getModuleSummary(bytes32 moduleId) external view returns (ModuleSummary memory) {
        return _summaries[moduleId];
    }

    function totalModules() external view returns (uint256) {
        return allModuleIds.length;
    }

    function getModuleSummaries(
        uint256 offset,
        uint256 limit
    ) external view returns (ModuleSummary[] memory out) {
        uint256 total = allModuleIds.length;
        if (offset >= total || limit == 0) {
            return new ModuleSummary[](0);
        }
        uint256 end = offset + limit;
        if (end > total) end = total;
        out = new ModuleSummary[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            out[i - offset] = _summaries[allModuleIds[i]];
        }
    }

    /// @notice Verifies every module version exists, no duplicate moduleId is present,
    ///         a kernel provider is included, and all `requires` capabilities are satisfied.
    function validateComposition(
        ModuleRef[] calldata modules
    ) external view returns (ModuleRecord[] memory records) {
        uint256 len = modules.length;
        if (len == 0) revert EmptyModuleList();

        records = new ModuleRecord[](len);
        bool hasKernel = false;
        uint256 totalProvides = 0;

        for (uint256 i = 0; i < len; i++) {
            bytes32 mid = modules[i].moduleId;
            for (uint256 j = 0; j < i; j++) {
                if (modules[j].moduleId == mid) {
                    revert DuplicateModule(mid);
                }
            }
            ModuleRecord memory rec = getModuleVersion(mid, modules[i].version);
            if (rec.kind == ModuleKind.Kernel) {
                hasKernel = true;
            }
            for (uint256 p = 0; p < rec.provides.length; p++) {
                if (rec.provides[p] == CAP_KERNEL) {
                    hasKernel = true;
                }
            }
            totalProvides += rec.provides.length;
            records[i] = rec;
        }

        if (!hasKernel) {
            revert MissingKernelModule();
        }

        bytes32[] memory providedCaps = new bytes32[](totalProvides);
        uint256 idx = 0;
        for (uint256 i = 0; i < len; i++) {
            bytes32[] memory prov = records[i].provides;
            for (uint256 p = 0; p < prov.length; p++) {
                providedCaps[idx++] = prov[p];
            }
        }

        for (uint256 i = 0; i < len; i++) {
            bytes32[] memory reqs = records[i].requires;
            for (uint256 r = 0; r < reqs.length; r++) {
                bytes32 req = reqs[r];
                bool satisfied = false;
                for (uint256 k = 0; k < providedCaps.length; k++) {
                    if (providedCaps[k] == req) {
                        satisfied = true;
                        break;
                    }
                }
                if (!satisfied) {
                    revert MissingCapability(records[i].moduleId, req);
                }
            }
        }
    }

    function _validateSlug(string calldata value) internal pure {
        bytes calldata b = bytes(value);
        if (b.length == 0 || b.length > 48) {
            revert InvalidIdentifier(value);
        }
        for (uint256 i = 0; i < b.length; i++) {
            uint8 c = uint8(b[i]);
            bool valid = (c >= 0x61 && c <= 0x7a) || // a-z
                (c >= 0x30 && c <= 0x39) || // 0-9
                c == 0x2d || // -
                c == 0x5f; // _
            if (!valid) {
                revert InvalidIdentifier(value);
            }
        }
    }
}

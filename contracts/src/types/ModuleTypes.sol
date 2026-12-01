// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

enum ModuleKind {
    Kernel,
    Service,
    Tab
}

struct AssetRef {
    string routePath; // Normalized relative path without leading slash, e.g. "modules/official/core@1.js"
    string ethfsFilename; // Key inside EthFS FileStore (0xFe1411d6864592549AdE050215482e4385dFa0FB)
    string contentType; // MIME type, e.g. "application/javascript", "application/wasm", "text/css"
    bool gzipped; // True to emit ERC-7618 "Content-Encoding: gzip"
}

struct ImportEntry {
    string specifier; // Bare ES module specifier, e.g. "@moduleth/core" or "preact"
    string routePath; // Target routePath served by the app, emitted as "./<routePath>"
}

struct ModuleInput {
    string namespace;
    string slug;
    ModuleKind kind;
    string label;
    string entrySpecifier;
    string manifestEthfsFile;
    bytes32[] provides;
    bytes32[] requires;
    address extension;
    AssetRef[] assets;
    ImportEntry[] imports;
}

struct ModuleRecord {
    bytes32 moduleId;
    uint32 version;
    string namespace;
    string slug;
    ModuleKind kind;
    string label;
    string entrySpecifier;
    string manifestEthfsFile;
    bytes32[] provides;
    bytes32[] requires;
    address extension;
    bool official;
    address publisher;
    uint64 publishedAt;
    AssetRef[] assets;
    ImportEntry[] imports;
}

struct ModuleSummary {
    bytes32 moduleId;
    string namespace;
    string slug;
    string label;
    ModuleKind latestKind;
    uint32 latestVersion;
    bool official;
}

struct ModuleRef {
    bytes32 moduleId;
    uint32 version;
}

struct ModuleConfigInput {
    bytes32 moduleId;
    string configJson;
    bytes extensionData;
}

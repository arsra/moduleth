// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {LibString} from "solady/utils/LibString.sol";
import {FileStore} from "ethfs/FileStore.sol";
import {IFileStore} from "ethfs/IFileStore.sol";
import {
    SAFE_SINGLETON_FACTORY,
    SAFE_SINGLETON_FACTORY_BYTECODE
} from "../lib/ethfs/packages/contracts/test/safeSingletonFactory.sol";
import {KeyValue} from "../src/interfaces/IERC5219.sol";
import {IModuleExtension} from "../src/interfaces/IModuleExtension.sol";
import {
    AssetRef,
    ImportEntry,
    ModuleConfigInput,
    ModuleInput,
    ModuleKind,
    ModuleRef
} from "../src/types/ModuleTypes.sol";
import {ModuleRegistry} from "../src/ModuleRegistry.sol";
import {ModulethApp} from "../src/ModulethApp.sol";
import {ModulethRenderer} from "../src/ModulethRenderer.sol";
import {ModulethFactory} from "../src/ModulethFactory.sol";
import {BoardExtension} from "../src/extensions/BoardExtension.sol";

contract RevertingUninstallExtension is IModuleExtension {
    bool public installed;

    function onInstall(bytes calldata) external override {
        installed = true;
    }

    function onConfigure(bytes calldata) external override {}

    function onUninstall() external pure override {
        revert("cannot trap app");
    }
}

contract ModulethTest is Test {
    FileStore public fileStore;
    ModuleRegistry public registry;
    ModulethFactory public factory;
    BoardExtension public boardExt;

    address public admin = makeAddr("admin");
    address public alice = makeAddr("alice");
    address public bob = makeAddr("bob");

    bytes32 public constant CAP_KERNEL = keccak256("kernel");
    bytes32 public constant CAP_TRANSPORT = keccak256("transport");
    bytes32 public constant CAP_CRDT = keccak256("crdt");

    bytes32 public coreId;
    bytes32 public adminModId;
    bytes32 public trysteroId;
    bytes32 public chatId;
    bytes32 public boardId;

    function setUp() public {
        vm.etch(SAFE_SINGLETON_FACTORY, SAFE_SINGLETON_FACTORY_BYTECODE);
        fileStore = new FileStore(SAFE_SINGLETON_FACTORY);

        registry = new ModuleRegistry(address(fileStore), admin);
        ModulethRenderer renderer = new ModulethRenderer(address(registry));
        ModulethApp appImpl = new ModulethApp(
            address(registry),
            address(fileStore),
            address(renderer)
        );
        factory = new ModulethFactory(
            address(registry),
            address(fileStore),
            address(appImpl),
            admin
        );
        boardExt = new BoardExtension();

        // Seed EthFS files (including simulated gzip binary payload)
        fileStore.createFile("vendor/preact@10.js.gz", string(abi.encodePacked(hex"1f8b08", "preact-gz-bytes")));
        fileStore.createFile("official/core@1.js.gz", string(abi.encodePacked(hex"1f8b08", "core-kernel-v1")));
        fileStore.createFile("official/admin@1.js.gz", string(abi.encodePacked(hex"1f8b08", "admin-drawer-v1")));
        fileStore.createFile("official/trystero@1.js.gz", string(abi.encodePacked(hex"1f8b08", "trystero-v1")));
        fileStore.createFile("official/chat@1.js.gz", string(abi.encodePacked(hex"1f8b08", "chat-v1")));
        fileStore.createFile("official/chat@1.manifest.json", "{\"options\":[\"historyMode\"]}");
        fileStore.createFile("official/board@1.js", "export default { id: 'official/board' };");

        vm.startPrank(admin);
        (coreId, ) = registry.publishModule(_coreInput());
        (adminModId, ) = registry.publishModule(_adminInput());
        (trysteroId, ) = registry.publishModule(_trysteroInput());
        (chatId, ) = registry.publishModule(_chatInput("chat-v1-label"));
        (boardId, ) = registry.publishModule(_boardInput());

        // Official starter template: core + trystero + chat
        ModuleRef[] memory baseMods = new ModuleRef[](3);
        baseMods[0] = ModuleRef(coreId, 1);
        baseMods[1] = ModuleRef(trysteroId, 1);
        baseMods[2] = ModuleRef(chatId, 1);

        ModuleConfigInput[] memory defaults = new ModuleConfigInput[](1);
        defaults[0] = ModuleConfigInput({
            moduleId: chatId,
            configJson: "{\"historyMode\":\"p2p-sync\",\"maxMessages\":200}",
            extensionData: ""
        });

        factory.createTemplate(
            ModulethFactory.TemplateInput({
                slug: "p2p-space",
                title: "Standard P2P Space",
                description: "Core shell + Trystero WebRTC + Chat",
                baseModules: baseMods,
                defaultConfigs: defaults
            })
        );
        vm.stopPrank();
    }

    function testNamespacePermissionsAndImmutableVersions() public {
        // Non-owner cannot publish to official/*
        vm.prank(alice);
        vm.expectRevert();
        registry.publishModule(_chatInput("unauthorized"));

        // Alice can publish her own custom module under "alice/notes"
        fileStore.createFile("alice/notes@1.js", "export default { id: 'alice/notes' };");
        vm.prank(alice);
        (bytes32 notesId, uint32 v1) = registry.publishModule(_customNotesInput("alice/notes@1.js", "Notes v1"));
        assertEq(v1, 1);
        assertEq(registry.namespaceOwners(keccak256("alice")), alice);

        // Bob cannot hijack "alice" namespace
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ModuleRegistry.UnauthorizedNamespace.selector, "alice"));
        registry.publishModule(_customNotesInput("alice/notes@1.js", "Hijack"));

        // Publishing v2 preserves v1 immutably
        fileStore.createFile("alice/notes@2.js", "export default { id: 'alice/notes-v2' };");
        vm.prank(alice);
        (, uint32 v2) = registry.publishModule(_customNotesInput("alice/notes@2.js", "Notes v2"));
        assertEq(v2, 2);
        assertEq(registry.getModuleVersion(notesId, 1).label, "Notes v1");
        assertEq(registry.getModuleVersion(notesId, 2).label, "Notes v2");
    }

    function testCapabilityValidationRevertsOnMissingTransport() public {
        // Chat requires CAP_TRANSPORT; omitting trystero must revert
        ModuleRef[] memory broken = new ModuleRef[](2);
        broken[0] = ModuleRef(coreId, 1);
        broken[1] = ModuleRef(chatId, 1);

        vm.expectRevert(
            abi.encodeWithSelector(ModuleRegistry.MissingCapability.selector, chatId, CAP_TRANSPORT)
        );
        registry.validateComposition(broken);
    }

    function testSpawnTemplateWithExtraModulesAndErc5219Serving() public {
        fileStore.createFile("alice/notes@1.js", "export default { id: 'alice/notes' };");
        vm.prank(alice);
        (bytes32 notesId, ) = registry.publishModule(_customNotesInput("alice/notes@1.js", "Notes"));

        // Alice spins up template 0 + extra official/board + her custom alice/notes,
        // and overrides Chat historyMode to "ephemeral" at creation time!
        ModuleRef[] memory extras = new ModuleRef[](2);
        extras[0] = ModuleRef(boardId, 1);
        extras[1] = ModuleRef(notesId, 1);

        ModuleConfigInput[] memory overrides = new ModuleConfigInput[](2);
        overrides[0] = ModuleConfigInput({
            moduleId: chatId,
            configJson: "{\"historyMode\":\"ephemeral\"}",
            extensionData: ""
        });
        overrides[1] = ModuleConfigInput({
            moduleId: boardId,
            configJson: "{\"postingPolicy\":\"owner-only\"}",
            extensionData: abi.encode(BoardExtension.PostingPolicy.OwnerOnly)
        });

        bytes32 salt = bytes32(uint256(42));
        address predicted = factory.predictAppAddress(alice, salt);

        vm.prank(alice);
        address appAddr = factory.createApp(
            0,
            "Alice </script><script>alert(1)</script> Room",
            extras,
            overrides,
            salt,
            false
        );
        assertEq(appAddr, predicted);

        ModulethApp app = ModulethApp(appAddr);
        assertEq(app.resolveMode(), bytes32("5219"));
        assertEq(app.owner(), alice);
        assertEq(app.getActiveModules().length, 5);

        // Verify ERC-5219 GET /
        (uint16 code, string memory html, KeyValue[] memory headers) = app.request(
            new string[](0),
            new KeyValue[](0)
        );
        assertEq(code, 200);
        assertEq(headers.length, 2);
        assertEq(headers[0].value, "text/html; charset=utf-8");
        assertEq(headers[1].key, "Content-Security-Policy");
        // App includes trystero (CAP_TRANSPORT), so connect-src permits wss:, and frame-ancestors 'none' is set
        assertTrue(LibString.contains(headers[1].value, "connect-src 'self' wss:"));
        assertTrue(LibString.contains(headers[1].value, "frame-ancestors 'none'"));
        assertFalse(LibString.contains(headers[1].value, "'unsafe-inline'\""));
        assertFalse(LibString.contains(headers[1].value, "'wasm-unsafe-eval'"));

        // XSS string must be escaped both in <title> and inside #moduleth-boot JSON
        assertFalse(LibString.contains(html, "</script><script>alert(1)"));
        assertTrue(LibString.contains(html, "\\u003c/script\\u003e"));
        assertTrue(LibString.contains(html, "\"historyMode\":\\\"ephemeral\\\"") || LibString.contains(html, "\\\"historyMode\\\":\\\"ephemeral\\\""));
        // Implicit admin module included while unfrozen
        assertTrue(LibString.contains(html, "\"adminEntry\":\"@moduleth/admin\""));
        // Deduplicated preact specifier appears once in importmap
        assertEq(_countOccurrences(html, "\"preact\":\"./vendor/preact@10.js\""), 1);

        // Verify ERC-5219 GET /modules/official/chat@1.js (gzipped asset)
        string[] memory chatPath = new string[](3);
        chatPath[0] = "modules";
        chatPath[1] = "official";
        chatPath[2] = "chat@1.js";
        (uint16 assetCode, string memory assetBody, KeyValue[] memory assetHeaders) = app.request(
            chatPath,
            new KeyValue[](0)
        );
        assertEq(assetCode, 200);
        assertEq(assetBody, string(abi.encodePacked(hex"1f8b08", "chat-v1")));
        assertEq(assetHeaders[0].value, "application/javascript");
        assertEq(assetHeaders[1].key, "Content-Encoding");
        assertEq(assetHeaders[1].value, "gzip");

        // Verify BoardExtension access control (OwnerOnly vs Anyone)
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(BoardExtension.UnauthorizedPoster.selector, appAddr, bob)
        );
        boardExt.createPost(appAddr, "Bob blocked", false);

        vm.prank(alice);
        boardExt.createPost(appAddr, "Welcome to Alice's Room", true);
        assertEq(boardExt.postCount(appAddr), 1);

        // Alice reconfigures BoardExtension to Anyone
        vm.prank(alice);
        app.setModuleConfig(
            boardId,
            "{\"postingPolicy\":\"anyone\"}",
            abi.encode(BoardExtension.PostingPolicy.Anyone)
        );

        vm.prank(bob);
        boardExt.createPost(appAddr, "Bob can post now!", false);
        assertEq(boardExt.postCount(appAddr), 2);
    }

    function testUpgradeBrokenExtensionRemovalAndFreeze() public {
        RevertingUninstallExtension badExt = new RevertingUninstallExtension();
        fileStore.createFile("alice/bad@1.js", "export default {};");

        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/alice/bad@1.js", "alice/bad@1.js", "application/javascript", false);
        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@alice/bad", "modules/alice/bad@1.js");

        vm.prank(alice);
        (bytes32 badModId, ) = registry.publishModule(
            ModuleInput({
                namespace: "alice",
                slug: "bad",
                kind: ModuleKind.Tab,
                label: "Bad Ext",
                entrySpecifier: "@alice/bad",
                manifestEthfsFile: "",
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(badExt),
                assets: assets,
                imports: imports
            })
        );

        ModuleRef[] memory extras = new ModuleRef[](1);
        extras[0] = ModuleRef(badModId, 1);

        vm.prank(alice);
        address appAddr = factory.createApp(
            0,
            "Upgradeable Space",
            extras,
            new ModuleConfigInput[](0),
            bytes32(uint256(7)),
            false
        );
        ModulethApp app = ModulethApp(appAddr);
        assertTrue(badExt.installed());

        // Publish official/chat v2 and upgrade app while removing badModId (whose onUninstall reverts!)
        fileStore.createFile("official/chat@2.js.gz", string(abi.encodePacked(hex"1f8b08", "chat-v2")));
        vm.prank(admin);
        (, uint32 chatV2) = registry.publishModule(_chatV2Input());
        assertEq(chatV2, 2);

        ModuleRef[] memory upgraded = new ModuleRef[](3);
        upgraded[0] = ModuleRef(coreId, 1);
        upgraded[1] = ModuleRef(trysteroId, 1);
        upgraded[2] = ModuleRef(chatId, 2);

        vm.prank(alice);
        app.setModules(upgraded, new ModuleConfigInput[](0));
        assertEq(app.getActiveModules().length, 3);
        assertEq(app.getActiveModules()[2].version, 2);

        // Freeze permanently locks the app and removes adminEntry from GET /
        vm.prank(alice);
        app.freeze();
        assertTrue(app.frozen());

        vm.prank(alice);
        vm.expectRevert(ModulethApp.AppIsFrozen.selector);
        app.setTitle("Should Fail");

        (, string memory frozenHtml, ) = app.request(new string[](0), new KeyValue[](0));
        assertTrue(LibString.contains(frozenHtml, "\"frozen\":true"));
        assertFalse(LibString.contains(frozenHtml, "\"adminEntry\""));
    }

    function testBornFrozenRenounceAndCapabilityDerivedCspAndErc8244Html() public {
        // Guard: standalone inline loader hardcodes rawAsset(string) selector 0xf494a84a
        assertEq(ModulethApp.rawAsset.selector, bytes4(0xf494a84a));

        // 1. Spawn a custom local-only app (core + board, NO transport/rpc/wasm) born frozen in creation tx
        ModuleRef[] memory localMods = new ModuleRef[](2);
        localMods[0] = ModuleRef(coreId, 1);
        localMods[1] = ModuleRef(boardId, 1);

        vm.prank(alice);
        address bornFrozenAddr = factory.createCustomApp(
            "Immutable Vault UI",
            localMods,
            new ModuleConfigInput[](0),
            bytes32(uint256(99)),
            true
        );

        ModulethApp frozenApp = ModulethApp(bornFrozenAddr);
        assertTrue(frozenApp.frozen());
        assertEq(frozenApp.owner(), alice);
        assertTrue(factory.getApps(0, 10)[0].frozenAtCreation);

        vm.prank(alice);
        vm.expectRevert(ModulethApp.AppIsFrozen.selector);
        frozenApp.setTitle("Immutable Forever");

        // Verify strict capability-derived CSP: connect-src 'self' only, no wss:, no wasm-unsafe-eval
        (, string memory localHtml, KeyValue[] memory localHeaders) = frozenApp.request(
            new string[](0),
            new KeyValue[](0)
        );
        assertTrue(LibString.contains(localHeaders[1].value, "connect-src 'self'; script-src 'self' 'sha256-"));
        assertFalse(LibString.contains(localHeaders[1].value, "wss:"));
        assertFalse(LibString.contains(localHeaders[1].value, "wasm-unsafe-eval"));
        assertFalse(LibString.contains(localHtml, "\"adminEntry\""));

        // Verify ERC-8244 standalone html() + rawAsset()
        string memory standalone = frozenApp.html();
        assertTrue(LibString.contains(standalone, "id=\"moduleth-boot\""));
        assertTrue(LibString.contains(standalone, "id=\"moduleth-bundle-map\""));
        assertTrue(LibString.contains(standalone, "script-src blob:; connect-src 'none'"));
        // Deduplicated vendor/preact@10.js asset appears once in standalone bundle map
        assertEq(_countOccurrences(standalone, "\"path\":\"vendor/preact@10.js\""), 1);

        bytes memory rawCore = frozenApp.rawAsset("modules/official/core@1.js");
        assertEq(rawCore, abi.encodePacked(hex"1f8b08", "core-kernel-v1"));

        vm.expectRevert(
            abi.encodeWithSelector(ModulethApp.AssetNotFound.selector, "modules/official/admin@1.js")
        );
        frozenApp.rawAsset("modules/official/admin@1.js"); // Frozen app does not expose implicit admin asset

        // 2. Verify WASM capability unlocks 'wasm-unsafe-eval' and renounceAndFreeze() zeroes owner
        fileStore.createFile("alice/zk@1.wasm.gz", string(abi.encodePacked(hex"1f8b08", "wasm-bytes")));
        fileStore.createFile("alice/zk@1.js", "export default {};");

        AssetRef[] memory wasmAssets = new AssetRef[](2);
        wasmAssets[0] = AssetRef("modules/alice/zk@1.wasm", "alice/zk@1.wasm.gz", "application/wasm", true);
        wasmAssets[1] = AssetRef("modules/alice/zk@1.js", "alice/zk@1.js", "application/javascript", false);
        ImportEntry[] memory wasmImports = new ImportEntry[](1);
        wasmImports[0] = ImportEntry("@alice/zk", "modules/alice/zk@1.js");

        vm.prank(alice);
        (bytes32 zkModId, ) = registry.publishModule(
            ModuleInput({
                namespace: "alice",
                slug: "zk",
                kind: ModuleKind.Tab,
                label: "ZK Prover",
                entrySpecifier: "@alice/zk",
                manifestEthfsFile: "",
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(0),
                assets: wasmAssets,
                imports: wasmImports
            })
        );

        ModuleRef[] memory zkAppMods = new ModuleRef[](2);
        zkAppMods[0] = ModuleRef(coreId, 1);
        zkAppMods[1] = ModuleRef(zkModId, 1);

        vm.prank(alice);
        address zkAppAddr = factory.createCustomApp(
            "ZK App",
            zkAppMods,
            new ModuleConfigInput[](0),
            bytes32(uint256(100)),
            false
        );
        ModulethApp zkApp = ModulethApp(zkAppAddr);

        (, , KeyValue[] memory zkHeaders) = zkApp.request(new string[](0), new KeyValue[](0));
        assertTrue(LibString.contains(zkHeaders[1].value, "'wasm-unsafe-eval'"));
        string memory zkStandalone = zkApp.html();
        assertTrue(
            LibString.contains(
                zkStandalone,
                "script-src blob: 'wasm-unsafe-eval'; connect-src blob:"
            )
        );

        vm.prank(alice);
        zkApp.renounceAndFreeze();
        assertTrue(zkApp.frozen());
        assertEq(zkApp.owner(), address(0));
    }

    /*//////////////////////////////////////////////////////////////
                             TEST FIXTURES
    //////////////////////////////////////////////////////////////*/

    function _coreInput() internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](2);
        assets[0] = AssetRef("vendor/preact@10.js", "vendor/preact@10.js.gz", "application/javascript", true);
        assets[1] = AssetRef("modules/official/core@1.js", "official/core@1.js.gz", "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](2);
        imports[0] = ImportEntry("preact", "vendor/preact@10.js");
        imports[1] = ImportEntry("@moduleth/core", "modules/official/core@1.js");

        bytes32[] memory provides = new bytes32[](1);
        provides[0] = CAP_KERNEL;

        return ModuleInput({
            namespace: "official",
            slug: "core",
            kind: ModuleKind.Kernel,
            label: "Core Kernel",
            entrySpecifier: "@moduleth/core",
            manifestEthfsFile: "",
            provides: provides,
            requires: new bytes32[](0),
            extension: address(0),
            assets: assets,
            imports: imports
        });
    }

    function _adminInput() internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/admin@1.js", "official/admin@1.js.gz", "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/admin", "modules/official/admin@1.js");

        return ModuleInput({
            namespace: "official",
            slug: "admin",
            kind: ModuleKind.Service,
            label: "Owner Admin",
            entrySpecifier: "@moduleth/admin",
            manifestEthfsFile: "",
            provides: new bytes32[](0),
            requires: new bytes32[](0),
            extension: address(0),
            assets: assets,
            imports: imports
        });
    }

    function _trysteroInput() internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/trystero@1.js", "official/trystero@1.js.gz", "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/trystero", "modules/official/trystero@1.js");

        bytes32[] memory provides = new bytes32[](1);
        provides[0] = CAP_TRANSPORT;

        return ModuleInput({
            namespace: "official",
            slug: "trystero",
            kind: ModuleKind.Service,
            label: "Trystero Connectivity",
            entrySpecifier: "@moduleth/trystero",
            manifestEthfsFile: "",
            provides: provides,
            requires: new bytes32[](0),
            extension: address(0),
            assets: assets,
            imports: imports
        });
    }

    function _chatInput(string memory label) internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](2);
        assets[0] = AssetRef("vendor/preact@10.js", "vendor/preact@10.js.gz", "application/javascript", true);
        assets[1] = AssetRef("modules/official/chat@1.js", "official/chat@1.js.gz", "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](2);
        imports[0] = ImportEntry("preact", "vendor/preact@10.js");
        imports[1] = ImportEntry("@moduleth/chat", "modules/official/chat@1.js");

        bytes32[] memory requires = new bytes32[](1);
        requires[0] = CAP_TRANSPORT;

        return ModuleInput({
            namespace: "official",
            slug: "chat",
            kind: ModuleKind.Tab,
            label: label,
            entrySpecifier: "@moduleth/chat",
            manifestEthfsFile: "official/chat@1.manifest.json",
            provides: new bytes32[](0),
            requires: requires,
            extension: address(0),
            assets: assets,
            imports: imports
        });
    }

    function _chatV2Input() internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/chat@2.js", "official/chat@2.js.gz", "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/chat", "modules/official/chat@2.js");

        bytes32[] memory requires = new bytes32[](1);
        requires[0] = CAP_TRANSPORT;

        return ModuleInput({
            namespace: "official",
            slug: "chat",
            kind: ModuleKind.Tab,
            label: "Chat v2",
            entrySpecifier: "@moduleth/chat",
            manifestEthfsFile: "",
            provides: new bytes32[](0),
            requires: requires,
            extension: address(0),
            assets: assets,
            imports: imports
        });
    }

    function _boardInput() internal view returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/board@1.js", "official/board@1.js", "application/javascript", false);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/board", "modules/official/board@1.js");

        return ModuleInput({
            namespace: "official",
            slug: "board",
            kind: ModuleKind.Tab,
            label: "Board",
            entrySpecifier: "@moduleth/board",
            manifestEthfsFile: "",
            provides: new bytes32[](0),
            requires: new bytes32[](0),
            extension: address(boardExt),
            assets: assets,
            imports: imports
        });
    }

    function _customNotesInput(
        string memory ethfsFile,
        string memory label
    ) internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/alice/notes.js", ethfsFile, "application/javascript", false);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@alice/notes", "modules/alice/notes.js");

        return ModuleInput({
            namespace: "alice",
            slug: "notes",
            kind: ModuleKind.Tab,
            label: label,
            entrySpecifier: "@alice/notes",
            manifestEthfsFile: "",
            provides: new bytes32[](0),
            requires: new bytes32[](0),
            extension: address(0),
            assets: assets,
            imports: imports
        });
    }

    function _countOccurrences(string memory haystack, string memory needle) internal pure returns (uint256 count) {
        bytes memory h = bytes(haystack);
        bytes memory n = bytes(needle);
        if (n.length == 0 || h.length < n.length) return 0;
        for (uint256 i = 0; i <= h.length - n.length; i++) {
            bool matchFound = true;
            for (uint256 j = 0; j < n.length; j++) {
                if (h[i + j] != n[j]) {
                    matchFound = false;
                    break;
                }
            }
            if (matchFound) {
                count++;
                i += n.length - 1;
            }
        }
    }
}

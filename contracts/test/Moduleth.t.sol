// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {LibString} from "solady/utils/LibString.sol";
import {SSTORE2} from "solady/utils/SSTORE2.sol";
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
import {SSTORE2ChunkReader} from "../src/utils/SSTORE2ChunkReader.sol";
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

contract TrackingExtension is IModuleExtension {
    struct State {
        bool installed;
        uint256 installCount;
        uint256 configureCount;
        uint256 uninstallCount;
        bytes lastInstallData;
        bytes lastConfigureData;
    }

    mapping(address app => State) internal _states;

    function onInstall(bytes calldata initData) external override {
        State storage s = _states[msg.sender];
        s.installed = true;
        s.installCount++;
        s.lastInstallData = initData;
    }

    function onConfigure(bytes calldata configData) external override {
        State storage s = _states[msg.sender];
        require(s.installed, "not installed");
        s.configureCount++;
        s.lastConfigureData = configData;
    }

    function onUninstall() external override {
        State storage s = _states[msg.sender];
        s.installed = false;
        s.uninstallCount++;
    }

    function getState(address app) external view returns (State memory) {
        return _states[app];
    }
}

/// @dev Hostile onUninstall: expands memory with all the gas it is given, then returns all of it,
///      so a caller that copies return data pays the same memory cost again with only 1/64 of the gas left
contract ReturnBombExtension is IModuleExtension {
    function onInstall(bytes calldata) external override {}

    function onConfigure(bytes calldata) external override {}

    function onUninstall() external view override {
        assembly {
            let size := 0x20
            for {} gt(gas(), 60000) {} {
                size := add(size, 0x400)
                mstore(size, 1)
            }
            return(0, size)
        }
    }
}

contract NonSstore2Contract {
    function ping() external pure returns (uint256) {
        return 1;
    }
}

contract ModulethTest is Test {
    address internal constant SAFE_SINGLETON_FACTORY =
        0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7;
    bytes internal constant SAFE_SINGLETON_FACTORY_BYTECODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
    bytes32 internal constant CHUNK_SALT = bytes32("Moduleth");
    uint256 internal constant MAX_CHUNK = 24_575;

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

    address[] internal preactPtrs;
    address[] internal corePtrs;
    address[] internal adminPtrs;
    address[] internal trysteroPtrs;
    address[] internal chatPtrs;
    address[] internal chatManifestPtrs;
    address[] internal boardPtrs;

    function setUp() public {
        vm.etch(SAFE_SINGLETON_FACTORY, SAFE_SINGLETON_FACTORY_BYTECODE);

        registry = new ModuleRegistry(admin);
        ModulethRenderer renderer = new ModulethRenderer(address(registry));
        ModulethApp appImpl = new ModulethApp(address(registry), address(renderer));
        factory = new ModulethFactory(address(registry), address(appImpl), admin);
        boardExt = new BoardExtension();

        // Seed direct SSTORE2 chunks via Safe Singleton Factory (including simulated gzip binary payloads)
        preactPtrs = _writeChunks(abi.encodePacked(hex"1f8b08", "preact-gz-bytes"));
        corePtrs = _writeChunks(abi.encodePacked(hex"1f8b08", "core-kernel-v1"));
        adminPtrs = _writeChunks(abi.encodePacked(hex"1f8b08", "admin-drawer-v1"));
        trysteroPtrs = _writeChunks(abi.encodePacked(hex"1f8b08", "trystero-v1"));
        chatPtrs = _writeChunks(abi.encodePacked(hex"1f8b08", "chat-v1"));
        chatManifestPtrs = _writeChunks("{\"options\":[\"historyMode\"]}");
        boardPtrs = _writeChunks("export default { id: 'official/board' };");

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
        address[] memory notesV1Ptrs = _writeChunks("export default { id: 'alice/notes' };");
        vm.prank(alice);
        (bytes32 notesId, uint32 v1) = registry.publishModule(
            _customNotesInput(notesV1Ptrs, "Notes v1")
        );
        assertEq(v1, 1);
        assertEq(registry.namespaceOwners(keccak256("alice")), alice);

        // Bob cannot hijack "alice" namespace
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(ModuleRegistry.UnauthorizedNamespace.selector, "alice")
        );
        registry.publishModule(_customNotesInput(notesV1Ptrs, "Hijack"));

        // Publishing v2 preserves v1 immutably
        address[] memory notesV2Ptrs = _writeChunks("export default { id: 'alice/notes-v2' };");
        vm.prank(alice);
        (, uint32 v2) = registry.publishModule(_customNotesInput(notesV2Ptrs, "Notes v2"));
        assertEq(v2, 2);
        assertEq(registry.getModuleVersion(notesId, 1).label, "Notes v1");
        assertEq(registry.getModuleVersion(notesId, 2).label, "Notes v2");

        // Verify readModuleManifest view on ModuleRegistry
        assertEq(registry.readModuleManifest(chatId, 1), "{\"options\":[\"historyMode\"]}");
        assertEq(registry.readModuleManifest(coreId, 1), "");
    }

    function testChunkPointerValidationAndMultiChunkStitching() public {
        // 1. Empty pointers array must revert
        AssetRef[] memory emptyAssets = new AssetRef[](1);
        emptyAssets[0] = AssetRef(
            "modules/alice/empty.js",
            new address[](0),
            "application/javascript",
            false
        );
        ImportEntry[] memory imps = new ImportEntry[](1);
        imps[0] = ImportEntry("@alice/empty", "modules/alice/empty.js");

        vm.prank(alice);
        vm.expectRevert(SSTORE2ChunkReader.EmptyChunkList.selector);
        registry.publishModule(
            ModuleInput({
                namespace: "alice",
                slug: "empty",
                kind: ModuleKind.Tab,
                label: "Empty",
                entrySpecifier: "@alice/empty",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(0),
                assets: emptyAssets,
                imports: imps
            })
        );

        // 2. Non-SSTORE2 contract (missing leading 0x00 STOP opcode) must revert
        NonSstore2Contract nonStop = new NonSstore2Contract();
        address[] memory badPtrs = new address[](1);
        badPtrs[0] = address(nonStop);
        emptyAssets[0].pointers = badPtrs;

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                SSTORE2ChunkReader.InvalidChunkPointer.selector,
                address(nonStop)
            )
        );
        registry.publishModule(
            ModuleInput({
                namespace: "alice",
                slug: "badptr",
                kind: ModuleKind.Tab,
                label: "BadPtr",
                entrySpecifier: "@alice/empty",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(0),
                assets: emptyAssets,
                imports: imps
            })
        );

        // 3. Multi-chunk SSTORE2 binary payload (>24,575 B across 2 chunks) stitches losslessly
        bytes memory largePayload = new bytes(MAX_CHUNK + 513);
        for (uint256 i = 0; i < largePayload.length; i++) {
            largePayload[i] = bytes1(uint8((i * 31 + 7) & 0xff));
        }
        address[] memory multiPtrs = _writeChunks(largePayload);
        assertEq(multiPtrs.length, 2);

        AssetRef[] memory largeAssets = new AssetRef[](1);
        largeAssets[0] = AssetRef(
            "modules/alice/large.bin",
            multiPtrs,
            "application/octet-stream",
            true
        );
        ImportEntry[] memory largeImps = new ImportEntry[](1);
        largeImps[0] = ImportEntry("@alice/large", "modules/alice/large.bin");

        vm.prank(alice);
        (bytes32 largeModId, ) = registry.publishModule(
            ModuleInput({
                namespace: "alice",
                slug: "large",
                kind: ModuleKind.Tab,
                label: "Large",
                entrySpecifier: "@alice/large",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(0),
                assets: largeAssets,
                imports: largeImps
            })
        );

        ModuleRef[] memory mods = new ModuleRef[](2);
        mods[0] = ModuleRef(coreId, 1);
        mods[1] = ModuleRef(largeModId, 1);

        vm.prank(alice);
        address appAddr = factory.createCustomApp(
            "Multi-Chunk App",
            mods,
            new ModuleConfigInput[](0),
            bytes32(uint256(777)),
            true
        );
        bytes memory stitched = ModulethApp(appAddr).rawAsset("modules/alice/large.bin");
        assertEq(keccak256(stitched), keccak256(largePayload));
        assertEq(stitched.length, largePayload.length);
    }

    function testCapabilityValidationRevertsOnMissingTransport() public {
        // Chat requires CAP_TRANSPORT; omitting trystero must revert
        ModuleRef[] memory broken = new ModuleRef[](2);
        broken[0] = ModuleRef(coreId, 1);
        broken[1] = ModuleRef(chatId, 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                ModuleRegistry.MissingCapability.selector,
                chatId,
                CAP_TRANSPORT
            )
        );
        registry.validateComposition(broken);
    }

    function testSpawnTemplateWithExtraModulesAndErc5219Serving() public {
        address[] memory notesPtrs = _writeChunks("export default { id: 'alice/notes' };");
        vm.prank(alice);
        (bytes32 notesId, ) = registry.publishModule(_customNotesInput(notesPtrs, "Notes"));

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
        assertTrue(LibString.contains(headers[1].value, "connect-src 'self' wss:"));
        assertTrue(LibString.contains(headers[1].value, "frame-ancestors 'none'"));
        assertFalse(LibString.contains(headers[1].value, "'unsafe-inline'\""));
        assertFalse(LibString.contains(headers[1].value, "'wasm-unsafe-eval'"));

        // XSS string must be escaped both in <title> and inside #moduleth-boot JSON
        assertFalse(LibString.contains(html, "</script><script>alert(1)"));
        assertTrue(LibString.contains(html, "\\u003c/script\\u003e"));
        assertTrue(
            LibString.contains(html, "\"historyMode\":\\\"ephemeral\\\"") ||
                LibString.contains(html, "\\\"historyMode\\\":\\\"ephemeral\\\"")
        );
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

        // Verify ERC-5219 GET /manifests/official/chat.json
        string[] memory manifestPath = new string[](3);
        manifestPath[0] = "manifests";
        manifestPath[1] = "official";
        manifestPath[2] = "chat.json";
        (uint16 manCode, string memory manBody, ) = app.request(manifestPath, new KeyValue[](0));
        assertEq(manCode, 200);
        assertEq(manBody, "{\"options\":[\"historyMode\"]}");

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
        address[] memory badPtrs = _writeChunks("export default {};");

        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/alice/bad@1.js", badPtrs, "application/javascript", false);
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
                manifestPointers: new address[](0),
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
        address[] memory chatV2Ptrs = _writeChunks(abi.encodePacked(hex"1f8b08", "chat-v2"));
        vm.prank(admin);
        (, uint32 chatV2) = registry.publishModule(_chatV2Input(chatV2Ptrs));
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
        assertEq(factory.totalApps(), 1);
        address[] memory aliceApps = factory.getAppsByCreator(alice);
        assertEq(aliceApps.length, 1);
        assertEq(aliceApps[0], bornFrozenAddr);

        vm.prank(alice);
        vm.expectRevert(ModulethApp.AppIsFrozen.selector);
        frozenApp.setTitle("Immutable Forever");

        (, string memory localHtml, KeyValue[] memory localHeaders) = frozenApp.request(
            new string[](0),
            new KeyValue[](0)
        );
        assertTrue(
            LibString.contains(localHeaders[1].value, "connect-src 'self'; script-src 'self' 'sha256-")
        );
        assertFalse(LibString.contains(localHeaders[1].value, "wss:"));
        assertFalse(LibString.contains(localHeaders[1].value, "wasm-unsafe-eval"));
        assertFalse(LibString.contains(localHtml, "\"adminEntry\""));

        string memory standalone = frozenApp.html();
        assertTrue(LibString.contains(standalone, "id=\"moduleth-boot\""));
        assertTrue(LibString.contains(standalone, "id=\"moduleth-bundle-map\""));
        assertTrue(LibString.contains(standalone, "script-src blob:; connect-src 'none'"));
        assertEq(_countOccurrences(standalone, "\"path\":\"vendor/preact@10.js\""), 1);
        // Standalone loader must embed exact on-chain sha256 per asset and never auto-read ?rpc= query params
        string memory expectedCoreSha = LibString.toHexStringNoPrefix(
            uint256(sha256(abi.encodePacked(hex"1f8b08", "core-kernel-v1"))),
            32
        );
        assertTrue(
            LibString.contains(
                standalone,
                string.concat("\"sha256\":\"", expectedCoreSha, "\"")
            )
        );
        assertFalse(LibString.contains(standalone, "location.search"));

        bytes memory rawCore = frozenApp.rawAsset("modules/official/core@1.js");
        assertEq(rawCore, abi.encodePacked(hex"1f8b08", "core-kernel-v1"));

        vm.expectRevert(
            abi.encodeWithSelector(
                ModulethApp.AssetNotFound.selector,
                "modules/official/admin@1.js"
            )
        );
        frozenApp.rawAsset("modules/official/admin@1.js");

        // Verify WASM capability unlocks 'wasm-unsafe-eval' and renounceAndFreeze() zeroes owner
        address[] memory zkWasmPtrs = _writeChunks(abi.encodePacked(hex"1f8b08", "wasm-bytes"));
        address[] memory zkJsPtrs = _writeChunks("export default {};");

        AssetRef[] memory wasmAssets = new AssetRef[](2);
        wasmAssets[0] = AssetRef("modules/alice/zk@1.wasm", zkWasmPtrs, "application/wasm", true);
        wasmAssets[1] = AssetRef("modules/alice/zk@1.js", zkJsPtrs, "application/javascript", false);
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
                manifestPointers: new address[](0),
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

    function testModuleUpgradeExtensionLifecycleTransitions() public {
        TrackingExtension extA = new TrackingExtension();
        TrackingExtension extB = new TrackingExtension();
        TrackingExtension extC = new TrackingExtension();
        RevertingUninstallExtension badExt = new RevertingUninstallExtension();
        address[] memory ptrs = _writeChunks("export default {};");

        // Publish 6 versions of alice/extmod:
        // v1: extA, v2: extB, v3: extB (same ext), v4: address(0), v5: extC, v6: badExt
        vm.startPrank(alice);
        (bytes32 extModId, uint32 ver) = registry.publishModule(
            _extModInput("extmod", address(extA), ptrs)
        );
        assertEq(ver, 1);
        (, ver) = registry.publishModule(_extModInput("extmod", address(extB), ptrs));
        assertEq(ver, 2);
        (, ver) = registry.publishModule(_extModInput("extmod", address(extB), ptrs));
        assertEq(ver, 3);
        (, ver) = registry.publishModule(_extModInput("extmod", address(0), ptrs));
        assertEq(ver, 4);
        (, ver) = registry.publishModule(_extModInput("extmod", address(extC), ptrs));
        assertEq(ver, 5);
        (, ver) = registry.publishModule(_extModInput("extmod", address(badExt), ptrs));
        assertEq(ver, 6);
        vm.stopPrank();

        // Create app with core + extmod v1 (extA)
        ModuleRef[] memory mods = new ModuleRef[](2);
        mods[0] = ModuleRef(coreId, 1);
        mods[1] = ModuleRef(extModId, 1);

        ModuleConfigInput[] memory cfgs = new ModuleConfigInput[](1);
        cfgs[0] = ModuleConfigInput(extModId, "{}", hex"aa");

        vm.prank(alice);
        address appAddr = factory.createCustomApp(
            "Ext Upgrade App",
            mods,
            cfgs,
            bytes32(uint256(501)),
            false
        );
        ModulethApp app = ModulethApp(appAddr);

        TrackingExtension.State memory st = extA.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.installCount, 1);
        assertEq(st.lastInstallData, hex"aa");

        // 1. Upgrade in place: v1 (extA) -> v2 (extB) with non-empty init data
        mods[1] = ModuleRef(extModId, 2);
        cfgs[0] = ModuleConfigInput(extModId, "{\"v\":2}", hex"bb");
        vm.prank(alice);
        app.setModules(mods, cfgs);

        st = extA.getState(appAddr);
        assertFalse(st.installed);
        assertEq(st.uninstallCount, 1);

        st = extB.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.installCount, 1);
        assertEq(st.configureCount, 0);
        assertEq(st.lastInstallData, hex"bb");

        // 2. Upgrade in place: v2 (extB) -> v3 (same extB) with config data -> only onConfigure
        mods[1] = ModuleRef(extModId, 3);
        cfgs[0] = ModuleConfigInput(extModId, "{\"v\":3}", hex"b3");
        vm.prank(alice);
        app.setModules(mods, cfgs);

        st = extB.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.installCount, 1);
        assertEq(st.uninstallCount, 0);
        assertEq(st.configureCount, 1);
        assertEq(st.lastConfigureData, hex"b3");

        // 3. Upgrade in place: v3 (extB) -> v4 (address(0), stateless) -> extB uninstalled
        mods[1] = ModuleRef(extModId, 4);
        vm.prank(alice);
        app.setModules(mods, new ModuleConfigInput[](0));

        st = extB.getState(appAddr);
        assertFalse(st.installed);
        assertEq(st.uninstallCount, 1);

        // 4. Upgrade in place: v4 (address(0)) -> v5 (extC) with empty extData -> extC installed
        mods[1] = ModuleRef(extModId, 5);
        vm.prank(alice);
        app.setModules(mods, new ModuleConfigInput[](0));

        st = extC.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.installCount, 1);
        assertEq(st.configureCount, 0);
        assertEq(st.lastInstallData, hex"");

        // 5. Upgrade in place: v5 (extC) -> v6 (badExt), then v6 (badExt) -> v1 (extA)
        //    Reverting onUninstall on badExt must not block upgrading to extA
        mods[1] = ModuleRef(extModId, 6);
        vm.prank(alice);
        app.setModules(mods, new ModuleConfigInput[](0));
        assertFalse(extC.getState(appAddr).installed);
        assertTrue(badExt.installed());

        mods[1] = ModuleRef(extModId, 1);
        cfgs[0] = ModuleConfigInput(extModId, "{}", hex"a2");
        vm.prank(alice);
        app.setModules(mods, cfgs);
        st = extA.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.installCount, 2);
        assertEq(st.lastInstallData, hex"a2");
    }

    function testSharedExtensionDeduplicationAcrossModules() public {
        TrackingExtension sharedExt = new TrackingExtension();
        address[] memory ptrs = _writeChunks("export default {};");

        vm.startPrank(alice);
        (bytes32 modOne, ) = registry.publishModule(_extModInput("shared1", address(sharedExt), ptrs));
        (bytes32 modTwo, ) = registry.publishModule(_extModInput("shared2", address(sharedExt), ptrs));
        vm.stopPrank();

        // Initialize with two modules sharing the same extension -> onInstall once, onConfigure once
        ModuleRef[] memory bothMods = new ModuleRef[](3);
        bothMods[0] = ModuleRef(coreId, 1);
        bothMods[1] = ModuleRef(modOne, 1);
        bothMods[2] = ModuleRef(modTwo, 1);

        ModuleConfigInput[] memory initCfgs = new ModuleConfigInput[](2);
        initCfgs[0] = ModuleConfigInput(modOne, "{}", hex"11");
        initCfgs[1] = ModuleConfigInput(modTwo, "{}", hex"22");

        vm.prank(alice);
        address appAddr = factory.createCustomApp(
            "Shared Ext App",
            bothMods,
            initCfgs,
            bytes32(uint256(502)),
            false
        );
        ModulethApp app = ModulethApp(appAddr);

        TrackingExtension.State memory st = sharedExt.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.installCount, 1);
        assertEq(st.configureCount, 1);
        assertEq(st.lastInstallData, hex"11");
        assertEq(st.lastConfigureData, hex"22");

        // Remove modOne while keeping modTwo -> sharedExt stays installed
        ModuleRef[] memory oneMod = new ModuleRef[](2);
        oneMod[0] = ModuleRef(coreId, 1);
        oneMod[1] = ModuleRef(modTwo, 1);
        vm.prank(alice);
        app.setModules(oneMod, new ModuleConfigInput[](0));

        st = sharedExt.getState(appAddr);
        assertTrue(st.installed);
        assertEq(st.uninstallCount, 0);

        // Re-add modOne, then remove both in a single call -> onUninstall fires once
        vm.prank(alice);
        app.setModules(bothMods, new ModuleConfigInput[](0));
        assertEq(sharedExt.getState(appAddr).installCount, 1);

        ModuleRef[] memory coreOnly = new ModuleRef[](1);
        coreOnly[0] = ModuleRef(coreId, 1);
        vm.prank(alice);
        app.setModules(coreOnly, new ModuleConfigInput[](0));

        st = sharedExt.getState(appAddr);
        assertFalse(st.installed);
        assertEq(st.uninstallCount, 1);
    }

    /*//////////////////////////////////////////////////////////////
                    PRE-TESTNET HARDENING REGRESSIONS
    //////////////////////////////////////////////////////////////*/

    /// @dev EIP-7825 per-transaction gas cap enforced on Ethereum L1 and Sepolia since Fusaka
    uint256 internal constant TX_GAS_CAP = 16_777_216;

    function testReturnBombExtensionCannotBlockRemoval() public {
        ReturnBombExtension bomb = new ReturnBombExtension();
        address[] memory ptrs = _writeChunks("export default {};");
        vm.prank(alice);
        (bytes32 bombModId, ) = registry.publishModule(_extModInput("bomb", address(bomb), ptrs));

        ModuleRef[] memory mods = new ModuleRef[](2);
        mods[0] = ModuleRef(coreId, 1);
        mods[1] = ModuleRef(bombModId, 1);
        vm.prank(alice);
        ModulethApp app = ModulethApp(
            factory.createCustomApp("Bomb App", mods, new ModuleConfigInput[](0), bytes32(uint256(901)), false)
        );

        ModuleRef[] memory coreOnly = new ModuleRef[](1);
        coreOnly[0] = ModuleRef(coreId, 1);
        vm.prank(alice);
        (bool ok, ) = address(app).call{gas: TX_GAS_CAP}(
            abi.encodeCall(ModulethApp.setModules, (coreOnly, new ModuleConfigInput[](0)))
        );
        assertTrue(ok, "hostile onUninstall must not block module removal");
        assertEq(app.getActiveModules().length, 1);
    }

    function testTitleLengthIsCapped() public {
        ModuleRef[] memory mods = new ModuleRef[](1);
        mods[0] = ModuleRef(coreId, 1);
        string memory maxTitle = _repeat("a", 128);
        string memory longTitle = _repeat("a", 129);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ModulethApp.TitleTooLong.selector, 129));
        factory.createCustomApp(longTitle, mods, new ModuleConfigInput[](0), bytes32(uint256(902)), false);

        vm.prank(alice);
        ModulethApp app = ModulethApp(
            factory.createCustomApp(maxTitle, mods, new ModuleConfigInput[](0), bytes32(uint256(902)), false)
        );
        assertEq(app.appTitle(), maxTitle);
        assertEq(app.MAX_TITLE_LENGTH(), 128);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ModulethApp.TitleTooLong.selector, 129));
        app.setTitle(longTitle);

        vm.prank(alice);
        app.setTitle(_repeat("b", 128));
        assertEq(app.appTitle(), _repeat("b", 128));
    }

    function testLaunchpadHtmlOmitsThirdPartyAppsAndAppHtmlEscapesMaxTitles() public {
        // '"' is the costliest character to escape (6 output bytes)
        string memory hostile = _repeat("\"", 128);
        ModuleRef[] memory mods = new ModuleRef[](1);
        mods[0] = ModuleRef(coreId, 1);
        address last;
        vm.startPrank(bob);
        for (uint256 i = 0; i < 50; i++) {
            last = factory.createCustomApp(hostile, mods, new ModuleConfigInput[](0), bytes32(i), false);
        }
        address xssApp = factory.createCustomApp(
            "</li><script>alert(1)</script>",
            mods,
            new ModuleConfigInput[](0),
            bytes32(uint256(50)),
            false
        );
        vm.stopPrank();

        assertEq(factory.totalApps(), 51);
        assertEq(factory.getAppsByCreator(bob).length, 51);

        // Fallback factory.html() stays O(1) gas and never lists third-party app titles or addresses
        uint256 g = gasleft();
        string memory page = factory.html();
        uint256 launchpadGas = g - gasleft();
        assertLt(launchpadGas, 250_000, "fallback factory.html() must stay O(1) gas");
        assertTrue(LibString.contains(page, "Spawned apps: <strong>51</strong>"));
        assertFalse(LibString.contains(page, "&quot;"), "third-party titles must not appear in factory.html()");
        assertFalse(LibString.contains(page, "<script>alert(1)"));
        assertFalse(LibString.contains(page, LibString.toHexStringChecksummed(last)));
        assertFalse(LibString.contains(page, LibString.toHexStringChecksummed(xssApp)));

        // Individual app html() remains bounded and escapes markup in its own <title>
        g = gasleft();
        string memory maxTitlePage = ModulethApp(last).html();
        uint256 appGas = g - gasleft();
        emit log_named_uint("factory.html() gas (51 apps)", launchpadGas);
        emit log_named_uint("app.html() gas, 128 '\"' title", appGas);
        assertLt(appGas, 2_000_000);
        assertTrue(LibString.contains(maxTitlePage, _repeat("&quot;", 128)));

        string memory xssPage = ModulethApp(xssApp).html();
        assertFalse(LibString.contains(xssPage, "<script>alert(1)"));
        assertTrue(LibString.contains(xssPage, "&lt;/li&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
    }

    function testPaginationClampsHugeLimits() public {
        uint256 max = type(uint256).max;
        assertEq(registry.getModuleSummaries(0, max).length, registry.totalModules());
        assertEq(registry.getModuleSummaries(2, max).length, registry.totalModules() - 2);
        assertEq(registry.getModuleSummaries(1, 2).length, 2);
        assertEq(factory.getTemplates(0, max).length, 1);

        ModuleRef[] memory mods = new ModuleRef[](2);
        mods[0] = ModuleRef(coreId, 1);
        mods[1] = ModuleRef(boardId, 1);
        ModuleConfigInput[] memory cfgs = new ModuleConfigInput[](1);
        cfgs[0] = ModuleConfigInput(boardId, "{}", abi.encode(BoardExtension.PostingPolicy.OwnerOnly));
        vm.startPrank(alice);
        address appAddr = factory.createCustomApp("Paged", mods, cfgs, bytes32(uint256(903)), false);
        factory.createCustomApp("Paged 2", mods, cfgs, bytes32(uint256(904)), false);
        boardExt.createPost(appAddr, "one", false);
        boardExt.createPost(appAddr, "two", false);
        boardExt.createPost(appAddr, "three", false);
        vm.stopPrank();

        assertEq(factory.totalApps(), 2);
        assertEq(factory.getAppsByCreator(alice).length, 2);
        assertEq(boardExt.getPosts(appAddr, 0, max).length, 3);
        BoardExtension.Post[] memory tail = boardExt.getPosts(appAddr, 1, max);
        assertEq(tail.length, 2);
        assertEq(tail[1].content, "three");
    }

    function testConfigsMustTargetActiveModules() public {
        ModuleRef[] memory coreOnly = new ModuleRef[](1);
        coreOnly[0] = ModuleRef(coreId, 1);
        ModuleConfigInput[] memory strayCfg = new ModuleConfigInput[](1);
        strayCfg[0] = ModuleConfigInput(chatId, "{\"historyMode\":\"ephemeral\"}", "");

        // initialize (via factory) rejects configs for modules outside the composition
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ModulethApp.ModuleNotInstalled.selector, chatId));
        factory.createCustomApp("Stray", coreOnly, strayCfg, bytes32(uint256(905)), false);

        // createApp overrides are checked against the merged module set
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ModulethApp.ModuleNotInstalled.selector, boardId));
        factory.createApp(
            0,
            "Stray Override",
            new ModuleRef[](0),
            _singleCfg(boardId, "{}"),
            bytes32(uint256(906)),
            false
        );

        // createTemplate rejects default configs for modules outside the template
        vm.expectRevert(abi.encodeWithSelector(ModulethFactory.ModuleNotInTemplate.selector, chatId));
        factory.createTemplate(
            ModulethFactory.TemplateInput({
                slug: "stray",
                title: "Stray",
                description: "",
                baseModules: coreOnly,
                defaultConfigs: strayCfg
            })
        );

        // Template app: core + trystero + chat, chat seeded with the template default config
        vm.prank(alice);
        ModulethApp app = ModulethApp(
            factory.createApp(0, "Config App", new ModuleRef[](0), new ModuleConfigInput[](0), bytes32(uint256(907)), false)
        );
        assertEq(app.moduleConfigs(chatId), "{\"historyMode\":\"p2p-sync\",\"maxMessages\":200}");

        ModuleRef[] memory noChat = new ModuleRef[](2);
        noChat[0] = ModuleRef(coreId, 1);
        noChat[1] = ModuleRef(trysteroId, 1);

        // setModules rejects configs for modules outside the next set
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ModulethApp.ModuleNotInstalled.selector, chatId));
        app.setModules(noChat, strayCfg);

        // Removing chat clears its config (and says so), so a re-add does not resurrect it
        vm.expectEmit(true, false, false, true, address(app));
        emit ModulethApp.ModuleConfigUpdated(chatId, "");
        vm.prank(alice);
        app.setModules(noChat, new ModuleConfigInput[](0));
        assertEq(app.moduleConfigs(chatId), "");

        ModuleRef[] memory withChat = new ModuleRef[](3);
        withChat[0] = ModuleRef(coreId, 1);
        withChat[1] = ModuleRef(trysteroId, 1);
        withChat[2] = ModuleRef(chatId, 1);
        vm.prank(alice);
        app.setModules(withChat, new ModuleConfigInput[](0));
        assertEq(app.moduleConfigs(chatId), "");

        // A retained module (here upgraded to a new version) keeps its config
        vm.prank(alice);
        app.setModuleConfig(chatId, "{\"maxMessages\":50}", "");
        address[] memory chatV2Ptrs = _writeChunks(abi.encodePacked(hex"1f8b08", "chat-v2"));
        vm.prank(admin);
        registry.publishModule(_chatV2Input(chatV2Ptrs));
        withChat[2] = ModuleRef(chatId, 2);
        vm.prank(alice);
        app.setModules(withChat, new ModuleConfigInput[](0));
        assertEq(app.moduleConfigs(chatId), "{\"maxMessages\":50}");
    }

    function _singleCfg(bytes32 moduleId, string memory json) internal pure returns (ModuleConfigInput[] memory cfgs) {
        cfgs = new ModuleConfigInput[](1);
        cfgs[0] = ModuleConfigInput(moduleId, json, "");
    }

    function _repeat(string memory unit, uint256 times) internal pure returns (string memory out) {
        for (uint256 i = 0; i < times; i++) {
            out = string.concat(out, unit);
        }
    }

    /*//////////////////////////////////////////////////////////////
                             TEST FIXTURES
    //////////////////////////////////////////////////////////////*/

    function _writeChunks(bytes memory data) internal returns (address[] memory pointers) {
        uint256 numChunks = (data.length + MAX_CHUNK - 1) / MAX_CHUNK;
        pointers = new address[](numChunks);
        for (uint256 i = 0; i < numChunks; i++) {
            uint256 start = i * MAX_CHUNK;
            uint256 end = start + MAX_CHUNK > data.length ? data.length : start + MAX_CHUNK;
            bytes memory chunk = bytes(LibString.slice(string(data), start, end));
            address predicted = SSTORE2.predictCounterfactualAddress(
                chunk,
                CHUNK_SALT,
                SAFE_SINGLETON_FACTORY
            );
            if (predicted.code.length == 0) {
                bytes memory initCode = abi.encodePacked(
                    bytes11(0x61000080600a3d393df300) |
                        bytes11(bytes3(uint24(chunk.length + 1))),
                    chunk
                );
                (bool ok, ) = SAFE_SINGLETON_FACTORY.call(abi.encodePacked(CHUNK_SALT, initCode));
                require(ok, "chunk deploy failed");
            }
            pointers[i] = predicted;
        }
    }

    function _coreInput() internal view returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](2);
        assets[0] = AssetRef("vendor/preact@10.js", preactPtrs, "application/javascript", true);
        assets[1] = AssetRef("modules/official/core@1.js", corePtrs, "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](2);
        imports[0] = ImportEntry("preact", "vendor/preact@10.js");
        imports[1] = ImportEntry("@moduleth/core", "modules/official/core@1.js");

        bytes32[] memory provides = new bytes32[](1);
        provides[0] = CAP_KERNEL;

        return
            ModuleInput({
                namespace: "official",
                slug: "core",
                kind: ModuleKind.Kernel,
                label: "Core Kernel",
                entrySpecifier: "@moduleth/core",
                manifestPointers: new address[](0),
                provides: provides,
                requires: new bytes32[](0),
                extension: address(0),
                assets: assets,
                imports: imports
            });
    }

    function _adminInput() internal view returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/admin@1.js", adminPtrs, "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/admin", "modules/official/admin@1.js");

        return
            ModuleInput({
                namespace: "official",
                slug: "admin",
                kind: ModuleKind.Service,
                label: "Owner Admin",
                entrySpecifier: "@moduleth/admin",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(0),
                assets: assets,
                imports: imports
            });
    }

    function _trysteroInput() internal view returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef(
            "modules/official/trystero@1.js",
            trysteroPtrs,
            "application/javascript",
            true
        );

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/trystero", "modules/official/trystero@1.js");

        bytes32[] memory provides = new bytes32[](1);
        provides[0] = CAP_TRANSPORT;

        return
            ModuleInput({
                namespace: "official",
                slug: "trystero",
                kind: ModuleKind.Service,
                label: "Trystero Connectivity",
                entrySpecifier: "@moduleth/trystero",
                manifestPointers: new address[](0),
                provides: provides,
                requires: new bytes32[](0),
                extension: address(0),
                assets: assets,
                imports: imports
            });
    }

    function _chatInput(string memory label) internal view returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](2);
        assets[0] = AssetRef("vendor/preact@10.js", preactPtrs, "application/javascript", true);
        assets[1] = AssetRef("modules/official/chat@1.js", chatPtrs, "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](2);
        imports[0] = ImportEntry("preact", "vendor/preact@10.js");
        imports[1] = ImportEntry("@moduleth/chat", "modules/official/chat@1.js");

        bytes32[] memory requires = new bytes32[](1);
        requires[0] = CAP_TRANSPORT;

        return
            ModuleInput({
                namespace: "official",
                slug: "chat",
                kind: ModuleKind.Tab,
                label: label,
                entrySpecifier: "@moduleth/chat",
                manifestPointers: chatManifestPtrs,
                provides: new bytes32[](0),
                requires: requires,
                extension: address(0),
                assets: assets,
                imports: imports
            });
    }

    function _chatV2Input(address[] memory v2Ptrs) internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/chat@2.js", v2Ptrs, "application/javascript", true);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/chat", "modules/official/chat@2.js");

        bytes32[] memory requires = new bytes32[](1);
        requires[0] = CAP_TRANSPORT;

        return
            ModuleInput({
                namespace: "official",
                slug: "chat",
                kind: ModuleKind.Tab,
                label: "Chat v2",
                entrySpecifier: "@moduleth/chat",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: requires,
                extension: address(0),
                assets: assets,
                imports: imports
            });
    }

    function _boardInput() internal view returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/official/board@1.js", boardPtrs, "application/javascript", false);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@moduleth/board", "modules/official/board@1.js");

        return
            ModuleInput({
                namespace: "official",
                slug: "board",
                kind: ModuleKind.Tab,
                label: "Board",
                entrySpecifier: "@moduleth/board",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(boardExt),
                assets: assets,
                imports: imports
            });
    }

    function _customNotesInput(
        address[] memory ptrs,
        string memory label
    ) internal pure returns (ModuleInput memory) {
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef("modules/alice/notes.js", ptrs, "application/javascript", false);

        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry("@alice/notes", "modules/alice/notes.js");

        return
            ModuleInput({
                namespace: "alice",
                slug: "notes",
                kind: ModuleKind.Tab,
                label: label,
                entrySpecifier: "@alice/notes",
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: address(0),
                assets: assets,
                imports: imports
            });
    }

    function _extModInput(
        string memory slug,
        address ext,
        address[] memory ptrs
    ) internal pure returns (ModuleInput memory) {
        string memory path = string.concat("modules/alice/", slug, ".js");
        string memory spec = string.concat("@alice/", slug);
        AssetRef[] memory assets = new AssetRef[](1);
        assets[0] = AssetRef(path, ptrs, "application/javascript", false);
        ImportEntry[] memory imports = new ImportEntry[](1);
        imports[0] = ImportEntry(spec, path);

        return
            ModuleInput({
                namespace: "alice",
                slug: slug,
                kind: ModuleKind.Tab,
                label: slug,
                entrySpecifier: spec,
                manifestPointers: new address[](0),
                provides: new bytes32[](0),
                requires: new bytes32[](0),
                extension: ext,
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

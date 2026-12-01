// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title Isolated stateful extension interface for Moduleth modules
/// @notice Invoked by a spawned ModulethApp instance (`msg.sender` is the app clone)
interface IModuleExtension {
    function onInstall(bytes calldata initData) external;
    function onConfigure(bytes calldata configData) external;
    function onUninstall() external;
}

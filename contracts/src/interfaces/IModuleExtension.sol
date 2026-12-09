// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title Isolated stateful extension interface for Moduleth modules
/// @notice Invoked by a spawned ModulethApp instance (`msg.sender` is the app clone)
interface IModuleExtension {
    /// @notice Called once when the extension's first module is installed; a revert blocks the install
    function onInstall(bytes calldata initData) external;

    /// @notice Called with non-empty extension data on configure / retained upgrade; a revert blocks the call
    function onConfigure(bytes calldata configData) external;

    /// @notice Best-effort hook when the extension's last module is removed: called with a fixed
    ///         200,000 gas stipend, its return data is ignored, and a failure never blocks removal
    function onUninstall() external;
}

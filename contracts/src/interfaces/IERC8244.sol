// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title ERC-8244 Contract-Hosted Application HTML (Draft)
/// @notice Enables any wallet, gateway (e.g. wei.limo, w4eth.io), or CLI (`cast call`)
///         to retrieve a self-contained HTML application in a single `eth_call`.
interface IERC8244 {
    function html() external view returns (string memory);
}

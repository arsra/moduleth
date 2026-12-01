// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

struct KeyValue {
    string key;
    string value;
}

/// @title ERC-5219 Contract Resource Requests + ERC-6944 Resolve Mode
interface IERC5219 {
    function resolveMode() external view returns (bytes32);

    function request(
        string[] memory resource,
        KeyValue[] memory params
    )
        external
        view
        returns (
            uint16 statusCode,
            string memory body,
            KeyValue[] memory headers
        );
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title SSTORE2ChunkReader — Validates and stitches ordered SSTORE2 bytecode chunks (0x00 STOP + payload)
library SSTORE2ChunkReader {
    error EmptyChunkList();
    error InvalidChunkPointer(address pointer);

    /// @notice Ensures at least one chunk pointer is provided and every pointer starts with 0x00 STOP + >=1 byte
    function validatePointers(address[] calldata pointers) internal view {
        if (pointers.length == 0) revert EmptyChunkList();
        validateOptionalPointers(pointers);
    }

    /// @notice Ensures every provided SSTORE2 chunk pointer starts with 0x00 STOP + >=1 byte (allows empty array)
    function validateOptionalPointers(address[] calldata pointers) internal view {
        for (uint256 i = 0; i < pointers.length; i++) {
            address ptr = pointers[i];
            if (!isValidPointer(ptr)) {
                revert InvalidChunkPointer(ptr);
            }
        }
    }

    /// @notice Checks `ptr.code.length >= 2 && ptr.code[0] == 0x00`
    function isValidPointer(address ptr) internal view returns (bool valid) {
        assembly {
            let size := extcodesize(ptr)
            if gt(size, 1) {
                extcodecopy(ptr, 0x00, 0, 1)
                valid := iszero(byte(0, mload(0x00)))
            }
        }
    }

    /// @notice Concatenates all SSTORE2 chunks into a single contiguous `bytes` buffer in one pass
    function readBytes(address[] memory pointers) internal view returns (bytes memory out) {
        bytes4 invalidSelector = InvalidChunkPointer.selector;
        assembly {
            let len := mload(pointers)
            out := mload(0x40)
            let cursor := add(out, 0x20)

            for {
                let i := 0
            } lt(i, len) {
                i := add(i, 1)
            } {
                let ptr := and(
                    mload(add(pointers, add(0x20, mul(i, 0x20)))),
                    0xffffffffffffffffffffffffffffffffffffffff
                )
                let codeSize := extcodesize(ptr)
                if lt(codeSize, 2) {
                    mstore(0x00, invalidSelector)
                    mstore(0x04, ptr)
                    revert(0x00, 0x24)
                }
                let chunkLen := sub(codeSize, 1)
                extcodecopy(ptr, cursor, 1, chunkLen)
                cursor := add(cursor, chunkLen)
            }

            let totalLen := sub(cursor, add(out, 0x20))
            mstore(out, totalLen)
            mstore(cursor, 0)
            mstore(0x40, add(add(out, 0x20), and(add(totalLen, 0x1f), not(0x1f))))
        }
    }

    /// @notice Concatenates all SSTORE2 chunks as `string memory` (for ERC-5219 `request()` responses)
    function readString(address[] memory pointers) internal view returns (string memory) {
        return string(readBytes(pointers));
    }
}

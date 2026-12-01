// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Safe JSON string and HTML escaping utilities for on-chain ERC-5219 HTML generation
library JsonEscape {
    bytes16 private constant HEX_DIGITS = "0123456789abcdef";

    /// @notice Escapes an arbitrary UTF-8 string for inclusion inside double-quoted JSON,
    ///         additionally escaping `<`, `>`, and `&` as `\u003c`, `\u003e`, `\u0026` so
    ///         `</script>` breakout inside `<script type="application/json">` is impossible.
    function escapeJson(string memory input) internal pure returns (string memory) {
        bytes memory src = bytes(input);
        uint256 extra = 0;
        for (uint256 i = 0; i < src.length; i++) {
            uint8 b = uint8(src[i]);
            if (b == 0x22 || b == 0x5c || b == 0x08 || b == 0x0c || b == 0x0a || b == 0x0d || b == 0x09) {
                extra += 1;
            } else if (b < 0x20 || b == 0x3c || b == 0x3e || b == 0x26) {
                extra += 5; // \u00XX is 6 chars instead of 1
            }
        }
        if (extra == 0) {
            return input;
        }

        bytes memory out = new bytes(src.length + extra);
        uint256 j = 0;
        for (uint256 i = 0; i < src.length; i++) {
            uint8 b = uint8(src[i]);
            if (b == 0x22) {
                out[j++] = "\\";
                out[j++] = '"';
            } else if (b == 0x5c) {
                out[j++] = "\\";
                out[j++] = "\\";
            } else if (b == 0x08) {
                out[j++] = "\\";
                out[j++] = "b";
            } else if (b == 0x0c) {
                out[j++] = "\\";
                out[j++] = "f";
            } else if (b == 0x0a) {
                out[j++] = "\\";
                out[j++] = "n";
            } else if (b == 0x0d) {
                out[j++] = "\\";
                out[j++] = "r";
            } else if (b == 0x09) {
                out[j++] = "\\";
                out[j++] = "t";
            } else if (b < 0x20 || b == 0x3c || b == 0x3e || b == 0x26) {
                out[j++] = "\\";
                out[j++] = "u";
                out[j++] = "0";
                out[j++] = "0";
                out[j++] = HEX_DIGITS[b >> 4];
                out[j++] = HEX_DIGITS[b & 0x0f];
            } else {
                out[j++] = bytes1(b);
            }
        }
        return string(out);
    }

    /// @notice Escapes `<`, `>`, `&`, `"`, and `'` for safe HTML text / attribute rendering
    function escapeHtml(string memory input) internal pure returns (string memory) {
        bytes memory src = bytes(input);
        uint256 extra = 0;
        for (uint256 i = 0; i < src.length; i++) {
            bytes1 c = src[i];
            if (c == "&") extra += 4; // &amp;
            else if (c == "<" || c == ">") extra += 3; // &lt; &gt;
            else if (c == '"') extra += 5; // &quot;
            else if (c == "'") extra += 4; // &#39;
        }
        if (extra == 0) return input;

        bytes memory out = new bytes(src.length + extra);
        uint256 j = 0;
        for (uint256 i = 0; i < src.length; i++) {
            bytes1 c = src[i];
            if (c == "&") {
                out[j++] = "&"; out[j++] = "a"; out[j++] = "m"; out[j++] = "p"; out[j++] = ";";
            } else if (c == "<") {
                out[j++] = "&"; out[j++] = "l"; out[j++] = "t"; out[j++] = ";";
            } else if (c == ">") {
                out[j++] = "&"; out[j++] = "g"; out[j++] = "t"; out[j++] = ";";
            } else if (c == '"') {
                out[j++] = "&"; out[j++] = "q"; out[j++] = "u"; out[j++] = "o"; out[j++] = "t"; out[j++] = ";";
            } else if (c == "'") {
                out[j++] = "&"; out[j++] = "#"; out[j++] = "3"; out[j++] = "9"; out[j++] = ";";
            } else {
                out[j++] = c;
            }
        }
        return string(out);
    }
}

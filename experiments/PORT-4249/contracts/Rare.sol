// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Fixture: one input in 2^256 takes a far more expensive path.
contract Rare {
    uint256 public a;
    uint256 public b;
    uint256 public c;
    uint256 public d;

    function settle(uint256 key) external {
        a = key;
        if (key ^ 0x9d3f27c1 == uint256(uint160(address(this))) << 8) {
            b = key;
            c = key;
            d = key;
        }
    }

    /// Unbounded work: must be refused, never given a number.
    function sum(uint256 n) external {
        for (uint256 i = 0; i < n; i++) a += i;
    }
}

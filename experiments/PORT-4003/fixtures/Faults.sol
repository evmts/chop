// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Each fN(1) fails at the statement marked "fault N". Bodies repeat messages, errors and empty reverts on
// purpose, because that is when the optimizer merges revert code.
library Bounds {
    function clamp(uint256 x) internal pure returns (uint256) {
        require(x > 100, "low"); // fault 7
        return x;
    }
}

contract Faults {
    error Bad(uint256 code);
    error Plain();
    uint256[] list;
    mapping(uint256 => uint256) seen;
    enum Kind { Idle, Busy }

    modifier positive(uint256 x) {
        require(x > 5, "low"); // fault 5
        _;
    }

    function f0(uint256 x) external pure { require(x != 0, "low"); require(x != 1, "low"); } // fault 0
    function f1(uint256 x) external pure {
        require(x != 0, "same");
        uint256 y = x * 3;
        require(y != 3, "same"); // fault 1
        require(y != 4, "same");
    }
    function f2(uint256 x) external pure {
        if (x == 0) revert Bad(1);
        if (x == 1) {
            revert Bad(2); // fault 2
        }
        revert Bad(3);
    }
    function f3(uint256 x) external pure {
        uint256 y = x + 1;
        if (y == 7) return;
        revert Plain(); // fault 3
    }
    function f4(uint256 x) external pure {
        require(x != 0);
        require(x != 1); // fault 4
        require(x != 2);
    }
    function f5(uint256 x) external positive(x) { list.push(x); }
    function f6(uint256 x) external view returns (uint256) {
        return list[x]; // fault 6
    }
    function f7(uint256 x) external pure returns (uint256) { return Bounds.clamp(x); }
    function f8(uint256 x) external pure returns (uint256) {
        uint256 y = x + 2;
        return y / (x - 1); // fault 8
    }
    function f9(uint256 x) external pure {
        assert(x > 0);
        assert(x > 1); // fault 9
    }
    function f10(uint256 x) external pure returns (Kind) {
        return Kind(x + 1); // fault 10
    }
    function f11(uint256 x) external {
        for (uint256 i = 0; i < 9; i++) {
            seen[i] = i;
            if (i > 6 * x) {
                revert Plain(); // fault 11
            }
        }
    }
    function f12(uint256 x) external {
        list.pop(); // fault 12
        list.push(x);
    }
    function f13(uint256 x) external view returns (uint256) {
        return this.g(x); // via 13
    }
    function g(uint256 x) external view returns (uint256) {
        require(seen[x] == 9, "same"); // fault 13
        return x;
    }
    function f14(uint256 x) external pure returns (uint8) {
        uint256 y = 200;
        return uint8(x) + uint8(y) + 56; // fault 14
    }
    function f15(uint256 x) external view {
        (bool ok, ) = address(this).staticcall(abi.encodeCall(this.f12, (x)));
        require(ok, "inner"); // fault 15
    }
}

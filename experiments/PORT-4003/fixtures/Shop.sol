// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Original fixtures: a small ledger token, a till that sells for it, and stress code.
contract Ledger {
    string public name;
    address public immutable owner;
    uint256 public total;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Moved(address indexed from, address indexed to, uint256 amount);
    error Short(address who, uint256 have, uint256 want);

    constructor(string memory name_, uint256 supply) {
        name = name_;
        owner = msg.sender;
        _mint(msg.sender, supply);
    }

    function _mint(address to, uint256 amount) internal {
        total += amount;
        balanceOf[to] += amount;
        emit Moved(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        uint256 have = balanceOf[from];
        if (have < amount) revert Short(from, have, amount);
        unchecked { balanceOf[from] = have - amount; }
        balanceOf[to] += amount;
        emit Moved(from, to, amount);
    }
}

contract Till {
    Ledger public ledger;
    uint256 public price = 3;
    uint256 public sold;
    address[] public buyers;

    constructor() payable {
        ledger = new Ledger("Beans", 1_000_000);
    }

    function buy(uint256 units) external payable {
        require(msg.value == units * price, "wrong payment");
        sold += units;
        buyers.push(msg.sender);
        ledger.transfer(msg.sender, units);
    }

    function refund(uint256 units) external {
        ledger.transferFrom(msg.sender, address(this), units);
        sold -= units;
        (bool ok, ) = msg.sender.call{value: units * price}("");
        require(ok, "refund failed");
    }

    // Catches a failure in a child call, then succeeds.
    function tryBuyMore(uint256 units) external returns (bool worked) {
        try ledger.transfer(msg.sender, units) returns (bool ok) { worked = ok; } catch { worked = false; }
    }
}

contract Lab {
    uint256[] public data;
    bytes32 public digest;

    function spin(uint256 n) external pure returns (uint256 x) {
        x = 1;
        for (uint256 i = 0; i < n; i++) x = mulmod(x, 0x10001 + i, type(uint256).max - 58) ^ (x << 7);
    }

    function sort(uint256 n) external returns (uint256) {
        uint256[] memory a = new uint256[](n);
        for (uint256 i = 0; i < n; i++) a[i] = uint256(keccak256(abi.encode(i))) % 1000;
        for (uint256 i = 1; i < n; i++) {
            uint256 v = a[i];
            uint256 j = i;
            while (j > 0 && a[j - 1] > v) { a[j] = a[j - 1]; j--; }
            a[j] = v;
        }
        data = a;
        digest = sha256(abi.encode(a));
        return a[n / 2];
    }

    function forever() external pure { while (true) {} }

    function dive(uint256 n) external returns (uint256) {
        return n == 0 ? gasleft() : this.dive(n - 1);
    }

    function hog(uint256 words) external pure returns (uint256) {
        uint256[] memory a = new uint256[](words);
        return a.length;
    }

    function recover(bytes32 h, uint8 v, bytes32 r, bytes32 s) external pure returns (address) {
        return ecrecover(h, v, r, s);
    }

    function clear() external { delete data; }

    function signed(int256 a, int256 b) external pure returns (int256, int256, int256) {
        unchecked { return (a / b, a % b, a >> 3); }
    }
}

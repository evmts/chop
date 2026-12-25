// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Fixture: an ordinary token-shaped contract with checked arithmetic, mappings and events.
contract Ledger {
    event Moved(address indexed from, address indexed to, uint256 amount);
    error Short(uint256 have, uint256 want);

    address public owner;
    uint256 public total;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        require(msg.sender == owner, "owner");
        total += amount;
        balanceOf[to] += amount;
        emit Moved(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed < amount) revert Short(allowed, amount);
        allowance[from][msg.sender] = allowed - amount;
        move(from, to, amount);
        return true;
    }

    function move(address from, address to, uint256 amount) private {
        uint256 have = balanceOf[from];
        if (have < amount) revert Short(have, amount);
        balanceOf[from] = have - amount;
        balanceOf[to] += amount;
        emit Moved(from, to, amount);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Not used while the engine was written. It stands in for "a contract the user brings".

library Fixed {
    function scale(uint128 x, uint128 y) internal pure returns (uint256) {
        return (uint256(x) * y) >> 64;
    }
}

abstract contract Owned {
    address internal immutable boss = msg.sender;
    modifier onlyBoss() {
        require(msg.sender == boss, "not the boss");
        _;
    }
}

contract Raffle is Owned {
    using Fixed for uint128;

    enum Phase { Open, Closed }
    struct Ticket { address holder; uint32 weight; bytes4 tag; }
    event Joined(address indexed holder, uint32 weight, bytes4 indexed tag, bytes note);
    error WrongPhase(Phase current);

    Phase public phase;
    Ticket[] public tickets;
    mapping(bytes32 => uint256[3]) internal history;

    function join(uint32 weight, bytes4 tag, bytes calldata note) external returns (uint256) {
        if (phase != Phase.Open) revert WrongPhase(phase);
        tickets.push(Ticket(msg.sender, weight, tag));
        history[keccak256(note)][tickets.length % 3] += weight;
        emit Joined(msg.sender, weight, tag, note);
        return tickets.length;
    }

    function totals(bytes calldata note) external view returns (uint256[3] memory) {
        return history[keccak256(note)];
    }

    function scaled(uint128 x, uint128 y) external pure returns (uint256) {
        return x.scale(y);
    }

    function pack(int24 a, bool b, address c, uint8[] memory d) external pure returns (bytes memory) {
        return abi.encodePacked(a, b, c, d, type(int24).min / (a == 0 ? int24(1) : a));
    }

    function leave() external {
        uint256 n = tickets.length;
        require(n > 0, "nobody joined");
        delete tickets[n - 1];
        tickets.pop();
    }

    function average() external view returns (uint256 mean) {
        uint256 sum;
        for (uint256 i; i < tickets.length; ++i) sum += tickets[i].weight;
        mean = sum / tickets.length;
    }

    function close() external onlyBoss {
        phase = Phase.Closed;
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @notice One basis-point fee shared by every payout contract on a chain.
contract FeeSchedule {
    error FeeTooHigh(uint16 feeBps);
    error NotAdmin(address caller);

    event FeeChanged(uint16 previousBps, uint16 currentBps);

    uint16 public constant MAX_FEE_BPS = 100;
    address public immutable admin;
    uint16 public feeBps;

    constructor(address initialAdmin, uint16 initialFeeBps) {
        if (initialFeeBps > MAX_FEE_BPS) revert FeeTooHigh(initialFeeBps);
        admin = initialAdmin;
        feeBps = initialFeeBps;
    }

    function setFee(uint16 nextBps) external {
        if (msg.sender != admin) revert NotAdmin(msg.sender);
        if (nextBps > MAX_FEE_BPS) revert FeeTooHigh(nextBps);
        emit FeeChanged(feeBps, nextBps);
        feeBps = nextBps;
    }

    function feeFor(uint256 amount) external view returns (uint256) {
        return (amount * feeBps) / 10_000;
    }
}

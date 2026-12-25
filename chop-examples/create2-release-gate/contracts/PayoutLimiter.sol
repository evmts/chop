// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

interface IFeeSchedule {
    function feeFor(uint256 amount) external view returns (uint256);
}

/// @notice Caps how much an operator can approve for payout per UTC day.
contract PayoutLimiter {
    error NotOperator(address caller);
    error OverDailyCap(uint256 requested, uint256 remaining);

    event PayoutApproved(uint256 indexed day, uint256 amount, uint256 fee);

    IFeeSchedule public immutable fees;
    address public immutable operator;
    uint256 public immutable dailyCap;
    mapping(uint256 day => uint256 amount) public approvedOn;

    constructor(address feeSchedule, address payoutOperator, uint256 capPerDay) {
        fees = IFeeSchedule(feeSchedule);
        operator = payoutOperator;
        dailyCap = capPerDay;
    }

    /// @return net The amount left for the recipient after the shared fee.
    function approvePayout(uint256 amount) external returns (uint256 net) {
        if (msg.sender != operator) revert NotOperator(msg.sender);
        uint256 day = block.timestamp / 1 days;
        uint256 remaining = dailyCap - approvedOn[day];
        if (amount > remaining) revert OverDailyCap(amount, remaining);
        approvedOn[day] += amount;
        uint256 fee = fees.feeFor(amount);
        emit PayoutApproved(day, amount, fee);
        return amount - fee;
    }
}

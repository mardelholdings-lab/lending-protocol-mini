// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MockOracle
/// @notice Settable price oracle for tests and demos. Prices are USD values
///         scaled by 1e18 (e.g. $2.00 = 2e18). The owner can move a price at
///         any time — which is exactly why a real protocol must never use an
///         oracle like this. Production systems use manipulation-resistant
///         feeds (e.g. Chainlink) plus staleness checks and sanity bounds.
/// @dev Test scaffolding only.
contract MockOracle {
    address public owner;
    mapping(address => uint256) internal _prices;

    event PriceSet(address indexed token, uint256 price);

    modifier onlyOwner() {
        require(msg.sender == owner, "Only owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    /// @notice Set the USD price (1e18-scaled) for a token.
    function setPrice(address token, uint256 price) external onlyOwner {
        require(token != address(0), "Zero token");
        require(price > 0, "Price is 0");
        _prices[token] = price;
        emit PriceSet(token, price);
    }

    /// @notice Current USD price (1e18-scaled) for a token. Reverts if unset.
    function getPrice(address token) external view returns (uint256) {
        uint256 price = _prices[token];
        require(price > 0, "Price not set");
        return price;
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IUniStableHub
/// @notice Minimal ERC-20 deposit interface used by deposit forwarders.
interface IUniStableHub {
    /// @notice Pulls ERC-20 tokens from the caller and credits actual receipts to an account.
    /// @param accountId Account ledger identifier.
    /// @param token Supported ERC-20 address.
    /// @param amount Requested transfer in the token's smallest units.
    function depositFor(bytes32 accountId, address token, uint256 amount) external;
}

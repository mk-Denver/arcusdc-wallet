// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockUSDT
/// @notice TESTNET ONLY: freely mintable demo token, not real USDT or a production asset.
contract MockUSDT is ERC20 {
    uint256 public constant MAX_MINT_PER_CALL = 10_000e6;

    error MintLimitExceeded(uint256 amount, uint256 limit);

    /// @notice Creates the ownerless, six-decimal UniStable demo faucet token.
    constructor() ERC20("Mock Tether USD (UniStable demo)", "USDT") {}

    /// @notice Returns the six-decimal precision of the demo token.
    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mints testnet tokens; callers can repeat requests without an aggregate cap.
    /// @param to Recipient of the newly minted demo tokens.
    /// @param amount Smallest units to mint, at most 10,000 tokens per call.
    function mint(address to, uint256 amount) external {
        if (amount > MAX_MINT_PER_CALL) revert MintLimitExceeded(amount, MAX_MINT_PER_CALL);
        _mint(to, amount);
    }
}

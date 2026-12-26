// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IStableSwapAdapter
/// @notice Pluggable exact-input ERC-20 liquidity venue; no native currency is accepted.
interface IStableSwapAdapter {
    /// @notice Quotes output in tokenOut's smallest units, including venue fees.
    /// @param tokenIn Input ERC-20 address.
    /// @param tokenOut Output ERC-20 address.
    /// @param amountIn Exact input in tokenIn's smallest units.
    /// @return amountOut Expected output in tokenOut's smallest units.
    function quote(address tokenIn, address tokenOut, uint256 amountIn)
        external view returns (uint256 amountOut);

    /// @notice Pulls exact input from msg.sender using allowance and sends output to recipient.
    /// @param tokenIn Input ERC-20 address.
    /// @param tokenOut Output ERC-20 address.
    /// @param amountIn Exact input in tokenIn's smallest units.
    /// @param minAmountOut Minimum acceptable output in tokenOut's smallest units.
    /// @param recipient Address receiving output tokens.
    /// @return amountOut Output delivered in tokenOut's smallest units.
    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) external returns (uint256 amountOut);
}

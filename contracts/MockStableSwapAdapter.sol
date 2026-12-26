// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IStableSwapAdapter} from "./interfaces/IStableSwapAdapter.sol";

/// @title MockStableSwapAdapter
/// @notice TESTNET/MOCK ONLY: owner-priced, pre-funded liquidity, not a market-price oracle.
/// @dev Rounds down on decimal conversion, rate application, then fee application.
///      Rebasing and transfer-tax tokens are not supported by swaps.
contract MockStableSwapAdapter is IStableSwapAdapter, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public feeBps = 5;
    mapping(address => bool) public supportedToken;
    mapping(address => uint8) public tokenDecimals;
    mapping(address => mapping(address => uint256)) public rateBps;

    error ZeroAddress();
    error UnsupportedToken(address token);
    error SameToken();
    error ZeroAmount();
    error InvalidFee(uint256 fee);
    error InvalidRate(uint256 rate);
    error InvalidDecimals(address token, uint8 decimals);
    error InsufficientLiquidity(address token, uint256 available, uint256 required);
    error Slippage(uint256 amountOut, uint256 minimum);
    error UnexpectedTransferAmount();

    /// @notice Emitted after input is pulled and output is delivered.
    event Swapped(address indexed tokenIn, address indexed tokenOut, address indexed sender,
        address recipient, uint256 amountIn, uint256 amountOut);
    /// @notice Emitted when the mock swap fee changes.
    event FeeBpsUpdated(uint256 feeBps);
    /// @notice Emitted when a directional pair rate changes.
    event RateBpsUpdated(address indexed tokenIn, address indexed tokenOut, uint256 rateBps);
    /// @notice Emitted when anyone supplies mock liquidity; amount is actual received.
    event LiquidityFunded(address indexed token, address indexed from, uint256 amount);
    /// @notice Emitted when the owner withdraws mock liquidity.
    event LiquidityWithdrawn(address indexed token, address indexed to, uint256 amount);

    /// @notice Registers the fixed token allowlist and sets the initial mock liquidity owner.
    /// @param owner Owner allowed to price swaps and remove liquidity.
    /// @param supportedTokens ERC-20 tokens accepted by the mock venue.
    constructor(address owner, address[] memory supportedTokens) Ownable(owner) {
        for (uint256 i; i < supportedTokens.length; ++i) {
            address token = supportedTokens[i];
            if (token == address(0) || token.code.length == 0) revert ZeroAddress();
            uint8 precision = IERC20Metadata(token).decimals();
            if (precision > 77) revert InvalidDecimals(token, precision);
            supportedToken[token] = true;
            tokenDecimals[token] = precision;
        }
    }

    /// @notice Adds supported-token liquidity; credits no withdrawable ownership claim.
    function fundLiquidity(address token, uint256 amount) external nonReentrant {
        _requireSupported(token);
        if (amount == 0) revert ZeroAmount();
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - beforeBalance;
        if (received == 0) revert ZeroAmount();
        emit LiquidityFunded(token, msg.sender, received);
    }

    /// @notice Lets the owner withdraw supported-token liquidity to a nonzero address.
    function withdrawLiquidity(address token, uint256 amount, address to) external onlyOwner nonReentrant {
        _requireSupported(token);
        if (to == address(0) || to == address(this)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        _requireLiquidity(token, amount);
        IERC20(token).safeTransfer(to, amount);
        emit LiquidityWithdrawn(token, to, amount);
    }

    /// @notice Sets the mock swap fee, bounded to 100 basis points.
    function setFeeBps(uint256 newFeeBps) external onlyOwner {
        if (newFeeBps > 100) revert InvalidFee(newFeeBps);
        feeBps = newFeeBps;
        emit FeeBpsUpdated(newFeeBps);
    }

    /// @notice Sets a directional pair rate between 9,000 and 11,000 basis points.
    function setRateBps(address tokenIn, address tokenOut, uint256 newRateBps) external onlyOwner {
        _requirePair(tokenIn, tokenOut);
        if (newRateBps < 9_000 || newRateBps > 11_000) revert InvalidRate(newRateBps);
        rateBps[tokenIn][tokenOut] = newRateBps;
        emit RateBpsUpdated(tokenIn, tokenOut, newRateBps);
    }

    /// @inheritdoc IStableSwapAdapter
    function quote(address tokenIn, address tokenOut, uint256 amountIn)
        public view override returns (uint256 amountOut)
    {
        _requirePair(tokenIn, tokenOut);
        if (amountIn == 0) revert ZeroAmount();
        uint8 decimalsIn = tokenDecimals[tokenIn];
        uint8 decimalsOut = tokenDecimals[tokenOut];
        uint256 scaled = amountIn;
        if (decimalsOut > decimalsIn) {
            scaled = Math.mulDiv(amountIn, 10 ** uint256(decimalsOut - decimalsIn), 1);
        } else if (decimalsIn > decimalsOut) {
            scaled = amountIn / (10 ** uint256(decimalsIn - decimalsOut));
        }
        uint256 rate = rateBps[tokenIn][tokenOut];
        if (rate == 0) rate = BPS;
        amountOut = Math.mulDiv(Math.mulDiv(scaled, rate, BPS), BPS - feeBps, BPS);
    }

    /// @inheritdoc IStableSwapAdapter
    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn,
        uint256 minAmountOut, address recipient) external override nonReentrant returns (uint256 amountOut)
    {
        if (recipient == address(0) || recipient == address(this)) revert ZeroAddress();
        amountOut = quote(tokenIn, tokenOut, amountIn);
        if (amountOut == 0) revert ZeroAmount();
        if (amountOut < minAmountOut) revert Slippage(amountOut, minAmountOut);
        _requireLiquidity(tokenOut, amountOut);
        uint256 beforeInput = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        if (IERC20(tokenIn).balanceOf(address(this)) - beforeInput != amountIn) {
            revert UnexpectedTransferAmount();
        }
        uint256 beforeOutput = IERC20(tokenOut).balanceOf(recipient);
        IERC20(tokenOut).safeTransfer(recipient, amountOut);
        if (IERC20(tokenOut).balanceOf(recipient) - beforeOutput != amountOut) {
            revert UnexpectedTransferAmount();
        }
        emit Swapped(tokenIn, tokenOut, msg.sender, recipient, amountIn, amountOut);
    }

    function _requireSupported(address token) private view {
        if (!supportedToken[token]) revert UnsupportedToken(token);
    }

    function _requirePair(address tokenIn, address tokenOut) private view {
        _requireSupported(tokenIn);
        _requireSupported(tokenOut);
        if (tokenIn == tokenOut) revert SameToken();
    }

    function _requireLiquidity(address token, uint256 amount) private view {
        uint256 available = IERC20(token).balanceOf(address(this));
        if (available < amount) revert InsufficientLiquidity(token, available, amount);
    }
}

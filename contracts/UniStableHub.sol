// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IStableSwapAdapter} from "./interfaces/IStableSwapAdapter.sol";
import {IUniStableHub} from "./interfaces/IUniStableHub.sol";

/// @title UniStableHub
/// @notice ERC-20 custody and operator-managed account ledger; account IDs confer no withdrawal authority.
/// @dev Arc USDC must be provided as a configured ERC-20, never as native value.
///      Admins trust token and adapter code. Rebasing tokens and sender-side transfer taxes are unsupported.
///      Each successful custody operation enforces balance >= liabilities for every token it touches.
contract UniStableHub is AccessControl, Pausable, ReentrancyGuard, IUniStableHub {
    using SafeERC20 for IERC20;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    mapping(bytes32 accountId => mapping(address token => uint256)) public accountBalance;
    mapping(address => uint256) public totalLiabilities;
    mapping(address => bool) public supportedToken;
    address[] private _supportedTokens;
    mapping(address => uint256) private _supportedTokenIndex;
    IStableSwapAdapter public adapter;

    error ZeroAddress();
    error NotContract(address target);
    error UnsupportedToken(address token);
    error ZeroAmount();
    error SameToken();
    error InvalidRecipient(address recipient);
    error InsufficientAccountBalance(bytes32 accountId, address token, uint256 available, uint256 required);
    error Slippage(uint256 received, uint256 minimum);
    error UnexpectedInputSpent(uint256 spent, uint256 expected);
    error UnexpectedBalanceChange(address token);
    error Insolvent(address token, uint256 balance, uint256 liabilities);
    error OutstandingLiabilities(address token, uint256 liabilities);

    /// @notice Emitted when actual received tokens are credited to an account.
    event Deposited(bytes32 indexed accountId, address indexed token, address indexed from, uint256 amount);
    /// @notice Emitted when an operator debits an account and transfers custody tokens.
    event PayoutExecuted(bytes32 indexed accountId, address indexed token, address indexed to, uint256 amount);
    /// @notice Emitted when an account's input tokens are exchanged for measured output tokens.
    event Routed(bytes32 indexed accountId, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);
    /// @notice Emitted when the trusted swap adapter changes.
    event AdapterUpdated(address indexed previousAdapter, address indexed newAdapter);
    /// @notice Emitted when a token's allowlist status changes.
    event SupportedTokenUpdated(address indexed token, bool supported);

    /// @notice Configures custody roles, the token allowlist, and the swap adapter.
    /// @param admin Initial default administrator and pauser.
    /// @param operator Initial account payout and routing operator.
    /// @param supportedTokens Initial supported ERC-20 token addresses.
    /// @param adapter_ Trusted swap adapter, whose address must contain code.
    constructor(address admin, address operator, address[] memory supportedTokens, IStableSwapAdapter adapter_) {
        if (admin == address(0) || operator == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, operator);
        _grantRole(PAUSER_ROLE, admin);
        for (uint256 i; i < supportedTokens.length; ++i) {
            _setSupportedToken(supportedTokens[i], true);
        }
        _setAdapter(adapter_);
    }

    /// @notice Returns the current token allowlist; ordering may change on removal.
    function getSupportedTokens() external view returns (address[] memory) {
        return _supportedTokens;
    }

    /// @inheritdoc IUniStableHub
    function depositFor(bytes32 accountId, address token, uint256 amount)
        external override whenNotPaused nonReentrant
    {
        _requireSupported(token);
        if (amount == 0) revert ZeroAmount();
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        _requireSolvent(token);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 afterBalance = IERC20(token).balanceOf(address(this));
        if (afterBalance < beforeBalance) revert UnexpectedBalanceChange(token);
        uint256 received = afterBalance - beforeBalance;
        if (received == 0) revert ZeroAmount();
        accountBalance[accountId][token] += received;
        totalLiabilities[token] += received;
        _requireSolvent(token);
        emit Deposited(accountId, token, msg.sender, received);
    }

    /// @notice Debits an account and sends supported tokens; only operators may authorize payouts.
    /// @param accountId Account to debit.
    /// @param token Supported ERC-20 to transfer.
    /// @param to Recipient, excluding zero and the hub itself.
    /// @param amount Smallest units to debit and transfer.
    function payout(bytes32 accountId, address token, address to, uint256 amount)
        external onlyRole(OPERATOR_ROLE) whenNotPaused nonReentrant
    {
        _requireSupported(token);
        if (to == address(0) || to == address(this)) revert InvalidRecipient(to);
        if (amount == 0) revert ZeroAmount();
        _requireSolvent(token);
        _debit(accountId, token, amount);
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransfer(to, amount);
        uint256 afterBalance = IERC20(token).balanceOf(address(this));
        if (afterBalance > beforeBalance || beforeBalance - afterBalance != amount) {
            revert UnexpectedBalanceChange(token);
        }
        _requireSolvent(token);
        emit PayoutExecuted(accountId, token, to, amount);
    }

    /// @notice Swaps an account's tokens, crediting measured output rather than adapter return data.
    /// @param accountId Account whose input is debited and output credited.
    /// @param tokenIn Supported input ERC-20.
    /// @param tokenOut Different supported output ERC-20.
    /// @param amountIn Exact input in smallest units.
    /// @param minAmountOut Minimum actual receipt in output's smallest units.
    function route(bytes32 accountId, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut)
        external onlyRole(OPERATOR_ROLE) whenNotPaused nonReentrant
    {
        _requireSupported(tokenIn);
        _requireSupported(tokenOut);
        if (tokenIn == tokenOut) revert SameToken();
        if (amountIn == 0) revert ZeroAmount();
        _requireSolvent(tokenIn);
        _requireSolvent(tokenOut);
        _debit(accountId, tokenIn, amountIn);

        IStableSwapAdapter currentAdapter = adapter;
        uint256 beforeInput = IERC20(tokenIn).balanceOf(address(this));
        uint256 beforeOutput = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(address(currentAdapter), amountIn);
        currentAdapter.swapExactIn(tokenIn, tokenOut, amountIn, minAmountOut, address(this));
        IERC20(tokenIn).forceApprove(address(currentAdapter), 0);
        uint256 afterInput = IERC20(tokenIn).balanceOf(address(this));
        uint256 afterOutput = IERC20(tokenOut).balanceOf(address(this));
        if (afterInput > beforeInput) revert UnexpectedBalanceChange(tokenIn);
        uint256 spent = beforeInput - afterInput;
        if (spent != amountIn) revert UnexpectedInputSpent(spent, amountIn);
        if (afterOutput < beforeOutput) revert UnexpectedBalanceChange(tokenOut);
        uint256 received = afterOutput - beforeOutput;
        if (received < minAmountOut) revert Slippage(received, minAmountOut);
        if (received == 0) revert ZeroAmount();
        accountBalance[accountId][tokenOut] += received;
        totalLiabilities[tokenOut] += received;
        _requireSolvent(tokenIn);
        _requireSolvent(tokenOut);
        emit Routed(accountId, tokenIn, tokenOut, amountIn, received);
    }

    /// @notice Replaces the trusted swap adapter; callable during a pause for recovery.
    function setAdapter(IStableSwapAdapter newAdapter) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        _setAdapter(newAdapter);
    }

    /// @notice Changes token support; tokens with outstanding liabilities cannot be disabled.
    function setSupportedToken(address token, bool supported) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        _setSupportedToken(token, supported);
    }

    /// @notice Stops deposits, payouts, and routing without blocking administrative recovery.
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @notice Resumes deposits, payouts, and routing.
    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function _debit(bytes32 accountId, address token, uint256 amount) private {
        uint256 balance = accountBalance[accountId][token];
        if (balance < amount) revert InsufficientAccountBalance(accountId, token, balance, amount);
        accountBalance[accountId][token] = balance - amount;
        totalLiabilities[token] -= amount;
    }

    function _requireSupported(address token) private view {
        if (!supportedToken[token]) revert UnsupportedToken(token);
    }

    function _requireSolvent(address token) private view {
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 liabilities = totalLiabilities[token];
        if (balance < liabilities) revert Insolvent(token, balance, liabilities);
    }

    function _setAdapter(IStableSwapAdapter newAdapter) private {
        _requireContract(address(newAdapter));
        address previous = address(adapter);
        adapter = newAdapter;
        emit AdapterUpdated(previous, address(newAdapter));
    }

    function _setSupportedToken(address token, bool supported) private {
        _requireContract(token);
        if (supportedToken[token] == supported) return;
        if (supported) {
            supportedToken[token] = true;
            _supportedTokenIndex[token] = _supportedTokens.length;
            _supportedTokens.push(token);
        } else {
            uint256 liabilities = totalLiabilities[token];
            if (liabilities != 0) revert OutstandingLiabilities(token, liabilities);
            uint256 index = _supportedTokenIndex[token];
            address last = _supportedTokens[_supportedTokens.length - 1];
            _supportedTokens[index] = last;
            _supportedTokenIndex[last] = index;
            _supportedTokens.pop();
            delete _supportedTokenIndex[token];
            supportedToken[token] = false;
        }
        emit SupportedTokenUpdated(token, supported);
    }

    function _requireContract(address target) private view {
        if (target == address(0)) revert ZeroAddress();
        if (target.code.length == 0) revert NotContract(target);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUniStableHub} from "./interfaces/IUniStableHub.sol";

/// @title DepositForwarder
/// @notice EIP-1167 clone target that forwards only ERC-20 balances into one hub account.
/// @dev No native currency handling or arbitrary token rescue; the hub must support swept tokens.
contract DepositForwarder is Initializable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IUniStableHub public hub;
    bytes32 public accountId;

    error InvalidHub(address hub);
    error InvalidToken(address token);
    error NotInitialized();
    error ZeroBalance(address token);

    /// @notice Emitted when a forwarder submits its entire token balance to the hub.
    /// @dev Amount is the transfer requested; the hub's Deposited event records actual receipt.
    event Swept(bytes32 indexed accountId, address indexed token, uint256 amount);

    /// @notice Locks initialization on this implementation; clones retain independent initializable storage.
    constructor() {
        _disableInitializers();
    }

    /// @notice Initializes a clone once; factories must call this atomically with clone deployment.
    /// @param hub_ Hub contract receiving all swept tokens.
    /// @param accountId_ Account ledger identifier credited by this clone.
    function initialize(address hub_, bytes32 accountId_) external initializer {
        if (hub_ == address(0) || hub_.code.length == 0) revert InvalidHub(hub_);
        hub = IUniStableHub(hub_);
        accountId = accountId_;
    }

    /// @notice Lets anyone forward the full ERC-20 balance to the fixed account in the hub.
    /// @param token ERC-20 supported by the configured hub.
    function sweep(address token) external nonReentrant {
        IUniStableHub currentHub = hub;
        if (address(currentHub) == address(0)) revert NotInitialized();
        if (token == address(0) || token.code.length == 0) revert InvalidToken(token);
        uint256 amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert ZeroBalance(token);
        IERC20(token).forceApprove(address(currentHub), amount);
        currentHub.depositFor(accountId, token, amount);
        IERC20(token).forceApprove(address(currentHub), 0);
        emit Swept(accountId, token, amount);
    }
}

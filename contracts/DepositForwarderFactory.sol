// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {DepositForwarder} from "./DepositForwarder.sol";

/// @title DepositForwarderFactory
/// @notice Permissionless, deterministic account deposit addresses for a fixed UniStable hub.
/// @dev Uses standard EIP-1167 init code and CREATE2 salt exactly equal to accountId.
contract DepositForwarderFactory {
    address public immutable implementation;
    address public immutable hub;

    error InvalidHub(address hub);

    /// @notice Emitted when the deterministic clone for an account is deployed and initialized.
    event ForwarderDeployed(bytes32 indexed accountId, address forwarder);

    /// @notice Creates the locked clone implementation and fixes the destination hub.
    /// @param hub_ Existing UniStable hub contract.
    constructor(address hub_) {
        if (hub_ == address(0) || hub_.code.length == 0) revert InvalidHub(hub_);
        hub = hub_;
        implementation = address(new DepositForwarder());
    }

    /// @notice Predicts an account's clone address, including before its deployment.
    /// @param accountId Exact CREATE2 salt, without hashing or namespacing.
    /// @return forwarder Deterministic EIP-1167 clone address.
    function predict(bytes32 accountId) public view returns (address forwarder) {
        return Clones.predictDeterministicAddress(implementation, accountId, address(this));
    }

    /// @notice Deploys and atomically initializes an account clone; reverts if already deployed.
    /// @param accountId Exact CREATE2 salt and hub account identifier.
    /// @return forwarder Deployed deposit forwarder address.
    function deploy(bytes32 accountId) external returns (address forwarder) {
        return _deploy(accountId);
    }

    /// @notice Deploys an absent clone and sweeps its prefunded ERC-20 balance in one transaction.
    /// @dev A failed sweep reverts a new deployment as well; deposits remain at the predicted address.
    /// @param accountId Account identifier and exact CREATE2 salt.
    /// @param token ERC-20 supported by the hub.
    function sweep(bytes32 accountId, address token) external {
        address forwarder = predict(accountId);
        if (forwarder.code.length == 0) forwarder = _deploy(accountId);
        DepositForwarder(forwarder).sweep(token);
    }

    function _deploy(bytes32 accountId) private returns (address forwarder) {
        forwarder = Clones.cloneDeterministic(implementation, accountId);
        DepositForwarder(forwarder).initialize(hub, accountId);
        emit ForwarderDeployed(accountId, forwarder);
    }
}

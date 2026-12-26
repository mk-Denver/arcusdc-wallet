// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@openzeppelin/contracts/utils/Errors.sol";
import {console2} from "forge-std/Test.sol";
import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {DepositForwarder} from "../DepositForwarder.sol";
import {DepositForwarderFactory} from "../DepositForwarderFactory.sol";
import {MockUSDT} from "../MockUSDT.sol";
import {TestToken} from "../test-helpers/UniStableMocks.sol";

contract UniStableForwarderTest is UniStableTestBase {
    DepositForwarder internal impl;

    function setUp() public override {
        super.setUp();
        impl = DepositForwarder(factory.implementation());
    }

    function _rawClone() internal returns (DepositForwarder) {
        return DepositForwarder(Clones.clone(address(impl)));
    }

    // ---------------------------------------------------------------- DepositForwarder
    function test_Forwarder_ImplementationInitializerDisabled() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(address(hub), ACC_A);
    }

    function test_Forwarder_InitializeOnceSetsState() public {
        DepositForwarder f = _rawClone();
        f.initialize(address(hub), ACC_A);
        assertEq(address(f.hub()), address(hub));
        assertEq(f.accountId(), ACC_A);
    }

    function test_RevertForwarder_DoubleInitialize() public {
        DepositForwarder f = _rawClone();
        f.initialize(address(hub), ACC_A);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        f.initialize(address(hub), ACC_B);
        assertEq(f.accountId(), ACC_A);
    }

    function test_RevertForwarder_InitializeInvalidHub() public {
        DepositForwarder f = _rawClone();
        vm.expectRevert(abi.encodeWithSelector(DepositForwarder.InvalidHub.selector, address(0)));
        f.initialize(address(0), ACC_A);
        vm.expectRevert(abi.encodeWithSelector(DepositForwarder.InvalidHub.selector, alice));
        f.initialize(alice, ACC_A);
    }

    function test_RevertForwarder_SweepBeforeInitialize() public {
        DepositForwarder f = _rawClone();
        vm.expectRevert(DepositForwarder.NotInitialized.selector);
        f.sweep(address(usdc));
    }

    function test_RevertForwarder_FactoryClonesCannotReinitialize() public {
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        f.initialize(address(hub), ACC_B);
    }

    function test_Forwarder_SweepForwardsAllAndEmits() public {
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        _mint(usdc, address(f), 77e6);
        vm.expectEmit(true, true, true, true, address(hub));
        emit UniStableHub.Deposited(ACC_A, address(usdc), address(f), 77e6);
        vm.expectEmit(true, true, false, true, address(f));
        emit DepositForwarder.Swept(ACC_A, address(usdc), 77e6);
        vm.prank(carol); // anyone may sweep
        f.sweep(address(usdc));
        assertEq(usdc.balanceOf(address(f)), 0);
        assertEq(usdc.allowance(address(f), address(hub)), 0);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 77e6);
        assertEq(hub.totalLiabilities(address(usdc)), 77e6);
    }

    function test_Forwarder_SweepsBothTokensIndependently() public {
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        _mint(usdc, address(f), 5e6);
        _mint(usdt, address(f), 9e6);
        f.sweep(address(usdc));
        assertEq(usdt.balanceOf(address(f)), 9e6);
        f.sweep(address(usdt));
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 5e6);
        assertEq(hub.accountBalance(ACC_A, address(usdt)), 9e6);
    }

    function test_Forwarder_FeeTokenSweepRecordsRequestedAndCreditsReceived() public {
        TestToken fee = new TestToken(6, 100);
        vm.prank(admin);
        hub.setSupportedToken(address(fee), true);
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        fee.mint(address(f), 100e6);
        vm.expectEmit(true, true, true, true, address(hub));
        emit UniStableHub.Deposited(ACC_A, address(fee), address(f), 99e6);
        vm.expectEmit(true, true, false, true, address(f));
        emit DepositForwarder.Swept(ACC_A, address(fee), 100e6);
        f.sweep(address(fee));
        assertEq(hub.accountBalance(ACC_A, address(fee)), 99e6);
    }

    function test_RevertForwarder_SweepInvalidToken() public {
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        vm.expectRevert(abi.encodeWithSelector(DepositForwarder.InvalidToken.selector, address(0)));
        f.sweep(address(0));
        vm.expectRevert(abi.encodeWithSelector(DepositForwarder.InvalidToken.selector, alice));
        f.sweep(alice);
    }

    function test_RevertForwarder_SweepZeroBalance() public {
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        vm.expectRevert(abi.encodeWithSelector(DepositForwarder.ZeroBalance.selector, address(usdc)));
        f.sweep(address(usdc));
    }

    function test_RevertForwarder_SweepUnsupportedTokenKeepsFunds() public {
        MockUSDT other = new MockUSDT();
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        other.mint(address(f), 1e6);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(other)));
        f.sweep(address(other));
        assertEq(other.balanceOf(address(f)), 1e6);
    }

    function test_RevertForwarder_SweepWhileHubPaused() public {
        DepositForwarder f = DepositForwarder(factory.deploy(ACC_A));
        _mint(usdc, address(f), 1e6);
        vm.prank(admin);
        hub.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        f.sweep(address(usdc));
        assertEq(usdc.balanceOf(address(f)), 1e6);
    }

    // ---------------------------------------------------------------- Factory basics
    function test_Factory_ConstructorState() public view {
        assertEq(factory.hub(), address(hub));
        assertTrue(address(impl).code.length > 0);
        assertEq(address(impl.hub()), address(0));
    }

    function test_RevertFactory_InvalidHub() public {
        vm.expectRevert(abi.encodeWithSelector(DepositForwarderFactory.InvalidHub.selector, address(0)));
        new DepositForwarderFactory(address(0));
        vm.expectRevert(abi.encodeWithSelector(DepositForwarderFactory.InvalidHub.selector, alice));
        new DepositForwarderFactory(alice);
    }

    function test_Factory_DeployMatchesPredictAndEmits() public {
        address predicted = factory.predict(ACC_A);
        vm.expectEmit(true, false, false, true, address(factory));
        emit DepositForwarderFactory.ForwarderDeployed(ACC_A, predicted);
        vm.prank(alice); // permissionless
        address deployed = factory.deploy(ACC_A);
        assertEq(deployed, predicted);
        assertEq(address(DepositForwarder(deployed).hub()), address(hub));
        assertEq(DepositForwarder(deployed).accountId(), ACC_A);
    }

    function test_Factory_DistinctAccountsGetDistinctAddresses() public {
        address a = factory.deploy(ACC_A);
        address b = factory.deploy(ACC_B);
        assertTrue(a != b);
        assertEq(DepositForwarder(b).accountId(), ACC_B);
    }

    function test_RevertFactory_DeployTwice() public {
        factory.deploy(ACC_A);
        vm.expectRevert(Errors.FailedDeployment.selector);
        factory.deploy(ACC_A);
    }

    // ---------------------------------------------------------------- CREATE2 property
    function test_Create2_PrefundBeforeDeploySweptToCorrectAccount() public {
        address predicted = factory.predict(ACC_A);
        _mint(usdc, predicted, 123e6);
        _mint(usdt, predicted, 45e6);
        assertEq(predicted.code.length, 0);

        vm.expectEmit(true, false, false, true, address(factory));
        emit DepositForwarderFactory.ForwarderDeployed(ACC_A, predicted);
        vm.expectEmit(true, true, true, true, address(hub));
        emit UniStableHub.Deposited(ACC_A, address(usdc), predicted, 123e6);
        vm.expectEmit(true, true, false, true, predicted);
        emit DepositForwarder.Swept(ACC_A, address(usdc), 123e6);
        vm.prank(carol);
        factory.sweep(ACC_A, address(usdc));

        assertTrue(predicted.code.length > 0);
        assertEq(usdc.balanceOf(predicted), 0);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 123e6);
        assertEq(hub.accountBalance(ACC_B, address(usdc)), 0);
        assertEq(hub.totalLiabilities(address(usdc)), 123e6);
        // second token: forwarder already exists, only sweeps
        factory.sweep(ACC_A, address(usdt));
        assertEq(hub.accountBalance(ACC_A, address(usdt)), 45e6);
        assertTrue(_solvent(usdc) && _solvent(usdt));
    }

    function test_Create2_PrefundThenPlainDeployThenSweep() public {
        address predicted = factory.predict(ACC_B);
        _mint(usdc, predicted, 10e6);
        assertEq(factory.deploy(ACC_B), predicted);
        assertEq(usdc.balanceOf(predicted), 10e6); // deploy alone does not move funds
        DepositForwarder(predicted).sweep(address(usdc));
        assertEq(hub.accountBalance(ACC_B, address(usdc)), 10e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 0);
    }

    function test_Create2_FundsAfterDeployAlsoCredited() public {
        address predicted = factory.deploy(ACC_A);
        _mint(usdc, predicted, 3e6);
        factory.sweep(ACC_A, address(usdc));
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 3e6);
    }

    function test_Create2_FailedSweepRevertsFreshDeployment() public {
        address predicted = factory.predict(ACC_A);
        MockUSDT other = new MockUSDT();
        other.mint(predicted, 1e6);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(other)));
        factory.sweep(ACC_A, address(other));
        assertEq(predicted.code.length, 0, "deployment rolled back");
        assertEq(other.balanceOf(predicted), 1e6, "funds remain at predicted address");
        // zero-balance sweep of a supported token also does not leave a clone behind
        vm.expectRevert(abi.encodeWithSelector(DepositForwarder.ZeroBalance.selector, address(usdc)));
        factory.sweep(ACC_A, address(usdc));
        assertEq(predicted.code.length, 0);
    }

    function test_Create2_AttackerCannotRedirectPrefundedFunds() public {
        address predicted = factory.predict(ACC_A);
        _mint(usdc, predicted, 50e6);
        // attacker deploys a clone for THEIR id; the ACC_A address is unaffected
        vm.prank(bob);
        factory.deploy(keccak256("attacker"));
        assertEq(usdc.balanceOf(predicted), 50e6);
        vm.prank(bob);
        factory.sweep(ACC_A, address(usdc));
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 50e6);
        assertEq(hub.accountBalance(keccak256("attacker"), address(usdc)), 0);
    }

    // ---------------------------------------------------------------- off-chain mirror (EIP-1167 + CREATE2)
    /// @dev Standard EIP-1167 creation code: 3d602d80600a3d3981f3 ++ runtime
    function _eip1167Init(address implementation) internal pure returns (bytes memory) {
        return abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3"
        );
    }

    function _eip1167Runtime(address implementation) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3");
    }

    function _offchainPredict(address deployer, bytes32 salt, address implementation) internal pure returns (address) {
        bytes32 initCodeHash = keccak256(_eip1167Init(implementation));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), deployer, salt, initCodeHash)))));
    }

    function test_Offchain_FormulaMatchesPredictAndDeployment() public {
        bytes memory init = _eip1167Init(address(impl));
        assertEq(init.length, 55); // 10 creation + 45 runtime
        address offchain = _offchainPredict(address(factory), ACC_A, address(impl));
        assertEq(offchain, factory.predict(ACC_A));
        address deployed = factory.deploy(ACC_A);
        assertEq(deployed, offchain);
        assertEq(deployed.code, _eip1167Runtime(address(impl)));
        console2.log("factory", address(factory));
        console2.log("implementation", address(impl));
        console2.log("initCodeHash");
        console2.logBytes32(keccak256(init));
        console2.log("predicted(ACC_A)", offchain);
    }

    function testFuzz_Offchain_FormulaMatchesPredictAndDeploy(bytes32 id) public {
        address offchain = _offchainPredict(address(factory), id, address(impl));
        assertEq(factory.predict(id), offchain);
        assertEq(factory.deploy(id), offchain);
        assertEq(DepositForwarder(offchain).accountId(), id);
    }

    function testFuzz_Create2_PrefundSweepCreditsExactAccount(bytes32 id, uint256 amount, address caller) public {
        amount = bound(amount, 1, 10_000e6);
        vm.assume(caller != address(0));
        address predicted = _offchainPredict(address(factory), id, address(impl));
        _mint(usdt, predicted, amount);
        vm.prank(caller);
        factory.sweep(id, address(usdt));
        assertEq(hub.accountBalance(id, address(usdt)), amount);
        assertEq(hub.totalLiabilities(address(usdt)), amount);
        assertEq(usdt.balanceOf(address(hub)), amount);
        assertEq(usdt.balanceOf(predicted), 0);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {MockUSDT} from "../MockUSDT.sol";
import {IStableSwapAdapter} from "../interfaces/IStableSwapAdapter.sol";
import {TestToken} from "../test-helpers/UniStableMocks.sol";

contract UniStableHubCoreTest is UniStableTestBase {
    // ---------------------------------------------------------------- deployment
    function test_Deploy_SetsRolesTokensAdapter() public view {
        assertTrue(hub.hasRole(hub.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(hub.hasRole(hub.PAUSER_ROLE(), admin));
        assertTrue(hub.hasRole(hub.OPERATOR_ROLE(), operator));
        assertFalse(hub.hasRole(hub.OPERATOR_ROLE(), admin));
        assertFalse(hub.hasRole(hub.PAUSER_ROLE(), operator));
        assertTrue(hub.supportedToken(address(usdc)));
        assertTrue(hub.supportedToken(address(usdt)));
        address[] memory list = hub.getSupportedTokens();
        assertEq(list.length, 2);
        assertEq(list[0], address(usdc));
        assertEq(list[1], address(usdt));
        assertEq(address(hub.adapter()), address(adapter));
        assertFalse(hub.paused());
    }

    function test_Deploy_EmitsAdapterAndTokenEvents() public {
        address[] memory toks = _toks(address(usdc), address(usdt));
        vm.expectEmit(true, false, false, true);
        emit UniStableHub.SupportedTokenUpdated(address(usdc), true);
        vm.expectEmit(true, false, false, true);
        emit UniStableHub.SupportedTokenUpdated(address(usdt), true);
        vm.expectEmit(true, true, false, false);
        emit UniStableHub.AdapterUpdated(address(0), address(adapter));
        new UniStableHub(admin, operator, toks, IStableSwapAdapter(address(adapter)));
    }

    function test_RevertDeploy_ZeroAdmin() public {
        address[] memory toks = _toks(address(usdc), address(usdt));
        vm.expectRevert(UniStableHub.ZeroAddress.selector);
        new UniStableHub(address(0), operator, toks, IStableSwapAdapter(address(adapter)));
    }

    function test_RevertDeploy_ZeroOperator() public {
        address[] memory toks = _toks(address(usdc), address(usdt));
        vm.expectRevert(UniStableHub.ZeroAddress.selector);
        new UniStableHub(admin, address(0), toks, IStableSwapAdapter(address(adapter)));
    }

    function test_RevertDeploy_ZeroAdapter() public {
        address[] memory toks = _toks(address(usdc), address(usdt));
        vm.expectRevert(UniStableHub.ZeroAddress.selector);
        new UniStableHub(admin, operator, toks, IStableSwapAdapter(address(0)));
    }

    function test_RevertDeploy_AdapterNotContract() public {
        address[] memory toks = _toks(address(usdc), address(usdt));
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.NotContract.selector, alice));
        new UniStableHub(admin, operator, toks, IStableSwapAdapter(alice));
    }

    function test_RevertDeploy_ZeroToken() public {
        address[] memory toks = _toks(address(usdc), address(0));
        vm.expectRevert(UniStableHub.ZeroAddress.selector);
        new UniStableHub(admin, operator, toks, IStableSwapAdapter(address(adapter)));
    }

    function test_RevertDeploy_TokenNotContract() public {
        address[] memory toks = _toks(address(usdc), alice);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.NotContract.selector, alice));
        new UniStableHub(admin, operator, toks, IStableSwapAdapter(address(adapter)));
    }

    // ---------------------------------------------------------------- depositFor
    function test_Deposit_CreditsAccountAndLiabilities() public {
        _deposit(alice, ACC_A, usdc, 500e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 500e6);
        assertEq(hub.accountBalance(ACC_A, address(usdt)), 0);
        assertEq(hub.totalLiabilities(address(usdc)), 500e6);
        assertEq(usdc.balanceOf(address(hub)), 500e6);
        assertEq(usdc.balanceOf(alice), 0);
    }

    function test_Deposit_AccumulatesAcrossDepositorsAndAccounts() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        _deposit(bob, ACC_A, usdc, 50e6);
        _deposit(bob, ACC_B, usdc, 7e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 150e6);
        assertEq(hub.accountBalance(ACC_B, address(usdc)), 7e6);
        assertEq(hub.totalLiabilities(address(usdc)), 157e6);
    }

    function test_Deposit_EmitsDeposited() public {
        _mint(usdc, alice, 10e6);
        vm.startPrank(alice);
        usdc.approve(address(hub), 10e6);
        vm.expectEmit(true, true, true, true, address(hub));
        emit UniStableHub.Deposited(ACC_A, address(usdc), alice, 10e6);
        hub.depositFor(ACC_A, address(usdc), 10e6);
        vm.stopPrank();
    }

    function test_Deposit_FeeOnTransferCreditsActualReceipt() public {
        TestToken fee = new TestToken(6, 100); // 1% transfer fee
        vm.prank(admin);
        hub.setSupportedToken(address(fee), true);
        fee.mint(alice, 1_000e6);
        vm.startPrank(alice);
        fee.approve(address(hub), 1_000e6);
        vm.expectEmit(true, true, true, true, address(hub));
        emit UniStableHub.Deposited(ACC_A, address(fee), alice, 990e6);
        hub.depositFor(ACC_A, address(fee), 1_000e6);
        vm.stopPrank();
        assertEq(hub.accountBalance(ACC_A, address(fee)), 990e6);
        assertEq(hub.totalLiabilities(address(fee)), 990e6);
        assertEq(fee.balanceOf(address(hub)), 990e6);
    }

    function test_RevertDeposit_Paused() public {
        vm.prank(admin);
        hub.pause();
        _mint(usdc, alice, 1e6);
        vm.startPrank(alice);
        usdc.approve(address(hub), 1e6);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        hub.depositFor(ACC_A, address(usdc), 1e6);
        vm.stopPrank();
    }

    function test_RevertDeposit_UnsupportedToken() public {
        MockUSDT other = new MockUSDT();
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(other)));
        hub.depositFor(ACC_A, address(other), 1);
    }

    function test_RevertDeposit_ZeroAmount() public {
        vm.expectRevert(UniStableHub.ZeroAmount.selector);
        hub.depositFor(ACC_A, address(usdc), 0);
    }

    function test_RevertDeposit_NoAllowance() public {
        _mint(usdc, alice, 5e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(hub), 0, 5e6));
        hub.depositFor(ACC_A, address(usdc), 5e6);
    }

    function test_RevertDeposit_InsufficientBalance() public {
        _mint(usdc, alice, 1e6);
        vm.startPrank(alice);
        usdc.approve(address(hub), 5e6);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, alice, 1e6, 5e6));
        hub.depositFor(ACC_A, address(usdc), 5e6);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- payout
    function test_Payout_DebitsAndTransfers() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        _payout(ACC_A, usdc, bob, 40e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 60e6);
        assertEq(hub.totalLiabilities(address(usdc)), 60e6);
        assertEq(usdc.balanceOf(bob), 40e6);
        assertEq(usdc.balanceOf(address(hub)), 60e6);
    }

    function test_Payout_FullBalance() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        _payout(ACC_A, usdc, bob, 100e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 0);
        assertEq(hub.totalLiabilities(address(usdc)), 0);
    }

    function test_Payout_EmitsPayoutExecuted() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        vm.expectEmit(true, true, true, true, address(hub));
        emit UniStableHub.PayoutExecuted(ACC_A, address(usdc), bob, 25e6);
        _payout(ACC_A, usdc, bob, 25e6);
    }

    function test_RevertPayout_NonOperator() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        bytes32 role = hub.OPERATOR_ROLE();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, role));
        hub.payout(ACC_A, address(usdc), alice, 1e6);
        // admin has no implicit operator rights
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, role));
        hub.payout(ACC_A, address(usdc), alice, 1e6);
    }

    function test_RevertPayout_Paused() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        vm.prank(admin);
        hub.pause();
        vm.prank(operator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        hub.payout(ACC_A, address(usdc), bob, 1e6);
    }

    function test_RevertPayout_UnsupportedToken() public {
        MockUSDT other = new MockUSDT();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(other)));
        hub.payout(ACC_A, address(other), bob, 1);
    }

    function test_RevertPayout_ZeroRecipient() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.InvalidRecipient.selector, address(0)));
        hub.payout(ACC_A, address(usdc), address(0), 1e6);
    }

    function test_RevertPayout_HubRecipient() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.InvalidRecipient.selector, address(hub)));
        hub.payout(ACC_A, address(usdc), address(hub), 1e6);
    }

    function test_RevertPayout_ZeroAmount() public {
        vm.prank(operator);
        vm.expectRevert(UniStableHub.ZeroAmount.selector);
        hub.payout(ACC_A, address(usdc), bob, 0);
    }

    function test_RevertPayout_InsufficientAccountBalanceEvenIfHubHoldsMore() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        _deposit(alice, ACC_B, usdc, 1_000e6); // hub has plenty, ACC_A does not
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                UniStableHub.InsufficientAccountBalance.selector, ACC_A, address(usdc), 10e6, 10e6 + 1
            )
        );
        hub.payout(ACC_A, address(usdc), bob, 10e6 + 1);
    }

    function test_RevertPayout_WrongTokenBalance() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(UniStableHub.InsufficientAccountBalance.selector, ACC_A, address(usdt), 0, 1)
        );
        hub.payout(ACC_A, address(usdt), bob, 1);
    }

    // ---------------------------------------------------------------- solvency guard
    function test_RevertWhenInsolvent_DepositPayoutRoute() public {
        TestToken t = new TestToken(6, 0);
        vm.startPrank(admin);
        hub.setSupportedToken(address(t), true);
        vm.stopPrank();
        t.mint(alice, 100e6);
        vm.startPrank(alice);
        t.approve(address(hub), 100e6);
        hub.depositFor(ACC_A, address(t), 100e6);
        vm.stopPrank();
        t.burn(address(hub), 40e6); // external loss of custody -> balance 60 < liabilities 100

        bytes memory err = abi.encodeWithSelector(UniStableHub.Insolvent.selector, address(t), 60e6, 100e6);
        vm.expectRevert(err);
        hub.depositFor(ACC_B, address(t), 1);

        vm.startPrank(operator);
        vm.expectRevert(err);
        hub.payout(ACC_A, address(t), bob, 1);
        vm.expectRevert(err);
        hub.route(ACC_A, address(t), address(usdc), 1e6, 0);
        vm.expectRevert(err);
        hub.route(ACC_A, address(usdc), address(t), 1e6, 0);
        vm.stopPrank();
    }

    function test_Donation_DoesNotAffectLiabilities() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        _mint(usdc, address(hub), 5e6); // unsolicited transfer
        assertEq(hub.totalLiabilities(address(usdc)), 10e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 10e6);
        assertTrue(_solvent(usdc));
    }
}

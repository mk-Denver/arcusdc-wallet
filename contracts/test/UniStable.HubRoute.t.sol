// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {MockUSDT} from "../MockUSDT.sol";
import {MockStableSwapAdapter} from "../MockStableSwapAdapter.sol";
import {IStableSwapAdapter} from "../interfaces/IStableSwapAdapter.sol";
import {ScriptedAdapter} from "../test-helpers/UniStableMocks.sol";

contract UniStableHubRouteTest is UniStableTestBase {
    ScriptedAdapter internal bad;

    function _useScripted(uint256 pullBps, uint256 out, uint256 refundIn, bool reenter) internal {
        bad = new ScriptedAdapter();
        bad.setScript(pullBps, out, refundIn, reenter);
        _mint(usdt, address(bad), 100e6);
        _mint(usdc, address(bad), 100e6);
        vm.prank(admin);
        hub.setAdapter(IStableSwapAdapter(address(bad)));
        _deposit(alice, ACC_A, usdc, 100e6);
    }

    // ---------------------------------------------------------------- happy
    function test_Route_SwapsAndCreditsMeasuredOutput() public {
        _deposit(alice, ACC_A, usdc, 1_000e6);
        _route(ACC_A, usdc, usdt, 1_000e6, 999e6);
        // default rate 1:1, fee 5 bps -> 999.5
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 0);
        assertEq(hub.accountBalance(ACC_A, address(usdt)), 999_500_000);
        assertEq(hub.totalLiabilities(address(usdc)), 0);
        assertEq(hub.totalLiabilities(address(usdt)), 999_500_000);
        assertEq(usdc.balanceOf(address(hub)), 0);
        assertEq(usdt.balanceOf(address(hub)), 999_500_000);
        assertTrue(_solvent(usdc) && _solvent(usdt));
    }

    function test_Route_EmitsRouted() public {
        _deposit(alice, ACC_A, usdc, 1_000e6);
        vm.expectEmit(true, false, false, true, address(hub));
        emit UniStableHub.Routed(ACC_A, address(usdc), address(usdt), 400e6, 399_800_000);
        _route(ACC_A, usdc, usdt, 400e6, 0);
    }

    function test_Route_LeavesNoResidualAllowance() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        _route(ACC_A, usdc, usdt, 10e6, 0);
        assertEq(usdc.allowance(address(hub), address(adapter)), 0);
    }

    function test_Route_UsesConfiguredRate() public {
        vm.prank(admin);
        adapter.setRateBps(address(usdc), address(usdt), 10_100);
        _deposit(alice, ACC_A, usdc, 1_000e6);
        _route(ACC_A, usdc, usdt, 1_000e6, 0);
        // 1000e6 * 10100/10000 = 1010e6; * 9995/10000 = 1009_495_000
        assertEq(hub.accountBalance(ACC_A, address(usdt)), 1_009_495_000);
    }

    function test_Route_OnlyAffectsTargetAccount() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        _deposit(alice, ACC_B, usdc, 100e6);
        _route(ACC_A, usdc, usdt, 100e6, 0);
        assertEq(hub.accountBalance(ACC_B, address(usdc)), 100e6);
        assertEq(hub.accountBalance(ACC_B, address(usdt)), 0);
    }

    // ---------------------------------------------------------------- reverts
    function test_RevertRoute_NonOperator() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        bytes32 role = hub.OPERATOR_ROLE();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, role));
        hub.route(ACC_A, address(usdc), address(usdt), 1e6, 0);
    }

    function test_RevertRoute_Paused() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        vm.prank(admin);
        hub.pause();
        vm.prank(operator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        hub.route(ACC_A, address(usdc), address(usdt), 1e6, 0);
    }

    function test_RevertRoute_UnsupportedIn() public {
        MockUSDT other = new MockUSDT();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(other)));
        hub.route(ACC_A, address(other), address(usdt), 1e6, 0);
    }

    function test_RevertRoute_UnsupportedOut() public {
        MockUSDT other = new MockUSDT();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(other)));
        hub.route(ACC_A, address(usdc), address(other), 1e6, 0);
    }

    function test_RevertRoute_SameToken() public {
        vm.prank(operator);
        vm.expectRevert(UniStableHub.SameToken.selector);
        hub.route(ACC_A, address(usdc), address(usdc), 1e6, 0);
    }

    function test_RevertRoute_ZeroAmount() public {
        vm.prank(operator);
        vm.expectRevert(UniStableHub.ZeroAmount.selector);
        hub.route(ACC_A, address(usdc), address(usdt), 0, 0);
    }

    function test_RevertRoute_InsufficientAccountBalance() public {
        _deposit(alice, ACC_A, usdc, 10e6);
        _deposit(alice, ACC_B, usdc, 100e6);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(UniStableHub.InsufficientAccountBalance.selector, ACC_A, address(usdc), 10e6, 11e6)
        );
        hub.route(ACC_A, address(usdc), address(usdt), 11e6, 0);
    }

    function test_RevertRoute_AdapterSlippageGuard() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        // quote = 99.95e6, ask for 100e6
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.Slippage.selector, 99_950_000, 100e6));
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 100e6);
        // state untouched
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 100e6);
    }

    function test_RevertRoute_AdapterInsufficientLiquidity() public {
        _deposit(alice, ACC_A, usdc, 100e6);
        vm.prank(admin);
        adapter.withdrawLiquidity(address(usdt), LIQ, admin);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(MockStableSwapAdapter.InsufficientLiquidity.selector, address(usdt), 0, 99_950_000)
        );
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 0);
    }

    function test_RevertRoute_HubSlippageWhenAdapterUnderdelivers() public {
        _useScripted(10_000, 90e6, 0, false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.Slippage.selector, 90e6, 95e6));
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 95e6);
    }

    function test_Route_HubCreditsMeasuredNotReturnedAmount() public {
        _useScripted(10_000, 90e6, 0, false);
        _route(ACC_A, usdc, usdt, 100e6, 80e6);
        assertEq(hub.accountBalance(ACC_A, address(usdt)), 90e6);
        assertTrue(_solvent(usdt));
    }

    function test_RevertRoute_AdapterDeliversZero() public {
        _useScripted(10_000, 0, 0, false);
        vm.prank(operator);
        vm.expectRevert(UniStableHub.ZeroAmount.selector);
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 0);
    }

    function test_RevertRoute_AdapterSpendsLessThanInput() public {
        _useScripted(5_000, 90e6, 0, false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnexpectedInputSpent.selector, 50e6, 100e6));
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 0);
    }

    function test_RevertRoute_AdapterSpendsMoreThanInput() public {
        // pullBps > 100% pulls more than approved -> adapter's transferFrom fails on allowance
        _useScripted(20_000, 90e6, 0, false);
        vm.prank(operator);
        vm.expectRevert();
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 0);
    }

    function test_RevertRoute_AdapterRefundsMoreInputThanPulled() public {
        _useScripted(10_000, 90e6, 100e6 + 1, false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnexpectedBalanceChange.selector, address(usdc)));
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 0);
    }

    function test_RevertRoute_AdapterReentersHub() public {
        _useScripted(10_000, 90e6, 0, true);
        vm.prank(operator);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        hub.route(ACC_A, address(usdc), address(usdt), 100e6, 0);
    }
}

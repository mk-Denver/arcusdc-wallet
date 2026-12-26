// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Vm} from "forge-std/Vm.sol";
import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {MockUSDT} from "../MockUSDT.sol";
import {MockStableSwapAdapter} from "../MockStableSwapAdapter.sol";
import {IStableSwapAdapter} from "../interfaces/IStableSwapAdapter.sol";

contract UniStableHubAdminTest is UniStableTestBase {
    function _unauth(address who, bytes32 role) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, who, role);
    }

    function _newAdapter() internal returns (MockStableSwapAdapter a) {
        a = new MockStableSwapAdapter(admin, _toks(address(usdc), address(usdt)));
    }

    // ---------------------------------------------------------------- setAdapter
    function test_SetAdapter_UpdatesAndEmits() public {
        MockStableSwapAdapter a2 = _newAdapter();
        vm.expectEmit(true, true, false, false, address(hub));
        emit UniStableHub.AdapterUpdated(address(adapter), address(a2));
        vm.prank(admin);
        hub.setAdapter(IStableSwapAdapter(address(a2)));
        assertEq(address(hub.adapter()), address(a2));
    }

    function test_SetAdapter_WorksWhilePaused() public {
        MockStableSwapAdapter a2 = _newAdapter();
        vm.startPrank(admin);
        hub.pause();
        hub.setAdapter(IStableSwapAdapter(address(a2)));
        vm.stopPrank();
        assertEq(address(hub.adapter()), address(a2));
    }

    function test_RevertSetAdapter_NonAdmin() public {
        MockStableSwapAdapter a2 = _newAdapter();
        bytes32 role = hub.DEFAULT_ADMIN_ROLE();
        vm.prank(operator);
        vm.expectRevert(_unauth(operator, role));
        hub.setAdapter(IStableSwapAdapter(address(a2)));
    }

    function test_RevertSetAdapter_ZeroAndNonContract() public {
        vm.startPrank(admin);
        vm.expectRevert(UniStableHub.ZeroAddress.selector);
        hub.setAdapter(IStableSwapAdapter(address(0)));
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.NotContract.selector, alice));
        hub.setAdapter(IStableSwapAdapter(alice));
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- setSupportedToken
    function test_SetSupportedToken_AddAndEmit() public {
        MockUSDT t = new MockUSDT();
        vm.expectEmit(true, false, false, true, address(hub));
        emit UniStableHub.SupportedTokenUpdated(address(t), true);
        vm.prank(admin);
        hub.setSupportedToken(address(t), true);
        assertTrue(hub.supportedToken(address(t)));
        assertEq(hub.getSupportedTokens().length, 3);
        assertEq(hub.getSupportedTokens()[2], address(t));
    }

    function test_SetSupportedToken_RemoveSwapsAndPops() public {
        MockUSDT t = new MockUSDT();
        vm.startPrank(admin);
        hub.setSupportedToken(address(t), true);
        vm.expectEmit(true, false, false, true, address(hub));
        emit UniStableHub.SupportedTokenUpdated(address(usdc), false);
        hub.setSupportedToken(address(usdc), false);
        vm.stopPrank();
        assertFalse(hub.supportedToken(address(usdc)));
        address[] memory list = hub.getSupportedTokens();
        assertEq(list.length, 2);
        assertEq(list[0], address(t)); // last element moved into removed slot
        assertEq(list[1], address(usdt));
        // the moved token can itself still be removed correctly
        vm.prank(admin);
        hub.setSupportedToken(address(t), false);
        list = hub.getSupportedTokens();
        assertEq(list.length, 1);
        assertEq(list[0], address(usdt));
    }

    function test_SetSupportedToken_NoOpEmitsNothing() public {
        vm.recordLogs();
        vm.startPrank(admin);
        hub.setSupportedToken(address(usdc), true); // already supported
        hub.setSupportedToken(address(new MockUSDT()), false); // never supported
        vm.stopPrank();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 0);
        assertEq(hub.getSupportedTokens().length, 2);
    }

    function test_RemovedTokenIsRejectedForDeposits() public {
        vm.prank(admin);
        hub.setSupportedToken(address(usdc), false);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.UnsupportedToken.selector, address(usdc)));
        hub.depositFor(ACC_A, address(usdc), 1);
    }

    function test_RevertSetSupportedToken_OutstandingLiabilities() public {
        _deposit(alice, ACC_A, usdc, 5e6);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.OutstandingLiabilities.selector, address(usdc), 5e6));
        hub.setSupportedToken(address(usdc), false);
        // after paying out everything it can be removed
        _payout(ACC_A, usdc, bob, 5e6);
        vm.prank(admin);
        hub.setSupportedToken(address(usdc), false);
        assertFalse(hub.supportedToken(address(usdc)));
    }

    function test_RevertSetSupportedToken_NonAdmin() public {
        bytes32 role = hub.DEFAULT_ADMIN_ROLE();
        vm.prank(operator);
        vm.expectRevert(_unauth(operator, role));
        hub.setSupportedToken(address(usdc), false);
    }

    function test_RevertSetSupportedToken_ZeroAndNonContract() public {
        vm.startPrank(admin);
        vm.expectRevert(UniStableHub.ZeroAddress.selector);
        hub.setSupportedToken(address(0), true);
        vm.expectRevert(abi.encodeWithSelector(UniStableHub.NotContract.selector, alice));
        hub.setSupportedToken(alice, true);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- pause / unpause
    function test_PauseUnpause_ByPauser() public {
        vm.prank(admin);
        hub.pause();
        assertTrue(hub.paused());
        vm.prank(admin);
        hub.unpause();
        assertFalse(hub.paused());
    }

    function test_PauseUnpause_EmitEvents() public {
        vm.expectEmit(false, false, false, true, address(hub));
        emit Pausable.Paused(admin);
        vm.prank(admin);
        hub.pause();
        vm.expectEmit(false, false, false, true, address(hub));
        emit Pausable.Unpaused(admin);
        vm.prank(admin);
        hub.unpause();
    }

    function test_PauseThenUnpauseRestoresOperations() public {
        vm.startPrank(admin);
        hub.pause();
        hub.unpause();
        vm.stopPrank();
        _deposit(alice, ACC_A, usdc, 1e6);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), 1e6);
    }

    function test_RevertPause_NonPauser() public {
        bytes32 role = hub.PAUSER_ROLE();
        vm.prank(operator);
        vm.expectRevert(_unauth(operator, role));
        hub.pause();
        vm.prank(alice);
        vm.expectRevert(_unauth(alice, role));
        hub.pause();
    }

    function test_RevertUnpause_NonPauser() public {
        vm.prank(admin);
        hub.pause();
        bytes32 role = hub.PAUSER_ROLE();
        vm.prank(operator);
        vm.expectRevert(_unauth(operator, role));
        hub.unpause();
    }

    function test_RevertPause_AlreadyPaused() public {
        vm.startPrank(admin);
        hub.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        hub.pause();
        vm.stopPrank();
    }

    function test_RevertUnpause_NotPaused() public {
        vm.prank(admin);
        vm.expectRevert(Pausable.ExpectedPause.selector);
        hub.unpause();
    }

    function test_AdminCanDelegatePauserRole() public {
        bytes32 role = hub.PAUSER_ROLE();
        vm.prank(admin);
        hub.grantRole(role, bob);
        vm.prank(bob);
        hub.pause();
        assertTrue(hub.paused());
    }

    function test_RevertGrantRole_NonAdmin() public {
        bytes32 role = hub.OPERATOR_ROLE();
        bytes32 adminRole = hub.DEFAULT_ADMIN_ROLE();
        vm.prank(operator);
        vm.expectRevert(_unauth(operator, adminRole));
        hub.grantRole(role, alice);
    }
}

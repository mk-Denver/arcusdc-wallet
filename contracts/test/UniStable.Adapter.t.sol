// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {MockStableSwapAdapter} from "../MockStableSwapAdapter.sol";
import {MockUSDT} from "../MockUSDT.sol";
import {TestToken} from "../test-helpers/UniStableMocks.sol";

contract UniStableAdapterTest is UniStableTestBase {
    // ---------------------------------------------------------------- deployment
    function test_Deploy_Defaults() public view {
        assertEq(adapter.owner(), admin);
        assertEq(adapter.feeBps(), 5);
        assertEq(adapter.BPS(), 10_000);
        assertTrue(adapter.supportedToken(address(usdc)));
        assertTrue(adapter.supportedToken(address(usdt)));
        assertEq(adapter.tokenDecimals(address(usdc)), 6);
    }

    function test_RevertDeploy_ZeroOrNonContractToken() public {
        vm.expectRevert(MockStableSwapAdapter.ZeroAddress.selector);
        new MockStableSwapAdapter(admin, _toks(address(usdc), address(0)));
        vm.expectRevert(MockStableSwapAdapter.ZeroAddress.selector);
        new MockStableSwapAdapter(admin, _toks(address(usdc), alice));
    }

    function test_RevertDeploy_InvalidDecimals() public {
        TestToken weird = new TestToken(78, 0);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.InvalidDecimals.selector, address(weird), 78));
        new MockStableSwapAdapter(admin, _toks(address(usdc), address(weird)));
    }

    // ---------------------------------------------------------------- fundLiquidity / withdrawLiquidity
    function test_FundLiquidity_EmitsAndIncreasesBalance() public {
        _mint(usdc, alice, 10e6);
        uint256 before = usdc.balanceOf(address(adapter));
        vm.startPrank(alice);
        usdc.approve(address(adapter), 10e6);
        vm.expectEmit(true, true, false, true, address(adapter));
        emit MockStableSwapAdapter.LiquidityFunded(address(usdc), alice, 10e6);
        adapter.fundLiquidity(address(usdc), 10e6);
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(adapter)), before + 10e6);
    }

    function test_RevertFundLiquidity_ZeroUnsupportedNoAllowance() public {
        vm.expectRevert(MockStableSwapAdapter.ZeroAmount.selector);
        adapter.fundLiquidity(address(usdc), 0);
        MockUSDT other = new MockUSDT();
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.UnsupportedToken.selector, address(other)));
        adapter.fundLiquidity(address(other), 1);
        _mint(usdc, alice, 1e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(adapter), 0, 1e6));
        adapter.fundLiquidity(address(usdc), 1e6);
    }

    function test_WithdrawLiquidity_OwnerTransfersAndEmits() public {
        vm.expectEmit(true, true, false, true, address(adapter));
        emit MockStableSwapAdapter.LiquidityWithdrawn(address(usdc), bob, 123e6);
        vm.prank(admin);
        adapter.withdrawLiquidity(address(usdc), 123e6, bob);
        assertEq(usdc.balanceOf(bob), 123e6);
        assertEq(usdc.balanceOf(address(adapter)), LIQ - 123e6);
    }

    function test_RevertWithdrawLiquidity_NonOwner() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        adapter.withdrawLiquidity(address(usdc), 1, alice);
    }

    function test_RevertWithdrawLiquidity_Invalid() public {
        vm.startPrank(admin);
        vm.expectRevert(MockStableSwapAdapter.ZeroAddress.selector);
        adapter.withdrawLiquidity(address(usdc), 1, address(0));
        vm.expectRevert(MockStableSwapAdapter.ZeroAddress.selector);
        adapter.withdrawLiquidity(address(usdc), 1, address(adapter));
        vm.expectRevert(MockStableSwapAdapter.ZeroAmount.selector);
        adapter.withdrawLiquidity(address(usdc), 0, admin);
        vm.expectRevert(
            abi.encodeWithSelector(MockStableSwapAdapter.InsufficientLiquidity.selector, address(usdc), LIQ, LIQ + 1)
        );
        adapter.withdrawLiquidity(address(usdc), LIQ + 1, admin);
        MockUSDT other = new MockUSDT();
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.UnsupportedToken.selector, address(other)));
        adapter.withdrawLiquidity(address(other), 1, admin);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- setFeeBps / setRateBps
    function test_SetFeeBps_UpdatesAndEmits() public {
        vm.expectEmit(false, false, false, true, address(adapter));
        emit MockStableSwapAdapter.FeeBpsUpdated(100);
        vm.prank(admin);
        adapter.setFeeBps(100);
        assertEq(adapter.feeBps(), 100);
        vm.prank(admin);
        adapter.setFeeBps(0);
        assertEq(adapter.feeBps(), 0);
    }

    function test_RevertSetFeeBps_TooHighOrNonOwner() public {
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.InvalidFee.selector, 101));
        adapter.setFeeBps(101);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        adapter.setFeeBps(1);
    }

    function test_SetRateBps_UpdatesBoundsAndEmits() public {
        vm.expectEmit(true, true, false, true, address(adapter));
        emit MockStableSwapAdapter.RateBpsUpdated(address(usdc), address(usdt), 9_000);
        vm.startPrank(admin);
        adapter.setRateBps(address(usdc), address(usdt), 9_000);
        assertEq(adapter.rateBps(address(usdc), address(usdt)), 9_000);
        assertEq(adapter.rateBps(address(usdt), address(usdc)), 0); // directional
        adapter.setRateBps(address(usdc), address(usdt), 11_000);
        assertEq(adapter.rateBps(address(usdc), address(usdt)), 11_000);
        vm.stopPrank();
    }

    function test_RevertSetRateBps_Invalid() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.InvalidRate.selector, 8_999));
        adapter.setRateBps(address(usdc), address(usdt), 8_999);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.InvalidRate.selector, 11_001));
        adapter.setRateBps(address(usdc), address(usdt), 11_001);
        vm.expectRevert(MockStableSwapAdapter.SameToken.selector);
        adapter.setRateBps(address(usdc), address(usdc), 10_000);
        MockUSDT other = new MockUSDT();
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.UnsupportedToken.selector, address(other)));
        adapter.setRateBps(address(other), address(usdc), 10_000);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        adapter.setRateBps(address(usdc), address(usdt), 10_000);
    }

    // ---------------------------------------------------------------- quote
    function test_Quote_DefaultRateAppliesFee() public view {
        assertEq(adapter.quote(address(usdc), address(usdt), 1_000e6), 999_500_000);
    }

    function test_Quote_RateThenFeeRoundDown() public {
        vm.prank(admin);
        adapter.setRateBps(address(usdc), address(usdt), 9_999);
        // 7 * 9999 / 10000 = 6 ; 6 * 9995 / 10000 = 5
        assertEq(adapter.quote(address(usdc), address(usdt), 7), 5);
    }

    function test_Quote_DecimalConversion6To18And18To6() public {
        TestToken t18 = new TestToken(18, 0);
        MockStableSwapAdapter a = new MockStableSwapAdapter(admin, _toks(address(usdc), address(t18)));
        vm.prank(admin);
        a.setFeeBps(0);
        assertEq(a.quote(address(usdc), address(t18), 5e6), 5e18);
        assertEq(a.quote(address(t18), address(usdc), 5e18), 5e6);
        assertEq(a.quote(address(t18), address(usdc), 5e18 + 999_999_999_999), 5e6); // truncates dust
    }

    function test_RevertQuote_Invalid() public {
        vm.expectRevert(MockStableSwapAdapter.ZeroAmount.selector);
        adapter.quote(address(usdc), address(usdt), 0);
        vm.expectRevert(MockStableSwapAdapter.SameToken.selector);
        adapter.quote(address(usdc), address(usdc), 1);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.UnsupportedToken.selector, alice));
        adapter.quote(alice, address(usdc), 1);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.UnsupportedToken.selector, alice));
        adapter.quote(address(usdc), alice, 1);
    }

    // ---------------------------------------------------------------- swapExactIn
    function test_SwapExactIn_MovesTokensAndEmits() public {
        _mint(usdc, alice, 100e6);
        vm.startPrank(alice);
        usdc.approve(address(adapter), 100e6);
        vm.expectEmit(true, true, true, true, address(adapter));
        emit MockStableSwapAdapter.Swapped(address(usdc), address(usdt), alice, bob, 100e6, 99_950_000);
        uint256 out = adapter.swapExactIn(address(usdc), address(usdt), 100e6, 99e6, bob);
        vm.stopPrank();
        assertEq(out, 99_950_000);
        assertEq(usdt.balanceOf(bob), 99_950_000);
        assertEq(usdc.balanceOf(alice), 0);
        assertEq(usdc.balanceOf(address(adapter)), LIQ + 100e6);
        assertEq(usdt.balanceOf(address(adapter)), LIQ - 99_950_000);
    }

    function test_RevertSwapExactIn_Invalid() public {
        _mint(usdc, alice, 100e6);
        vm.startPrank(alice);
        usdc.approve(address(adapter), 100e6);
        vm.expectRevert(MockStableSwapAdapter.ZeroAddress.selector);
        adapter.swapExactIn(address(usdc), address(usdt), 1e6, 0, address(0));
        vm.expectRevert(MockStableSwapAdapter.ZeroAddress.selector);
        adapter.swapExactIn(address(usdc), address(usdt), 1e6, 0, address(adapter));
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.Slippage.selector, 99_950_000, 100e6));
        adapter.swapExactIn(address(usdc), address(usdt), 100e6, 100e6, bob);
        vm.expectRevert(MockStableSwapAdapter.ZeroAmount.selector); // 1 unit * 0.9995 rounds to 0
        adapter.swapExactIn(address(usdc), address(usdt), 1, 0, bob);
        vm.stopPrank();
    }

    function test_RevertSwapExactIn_InsufficientLiquidity() public {
        vm.prank(admin);
        adapter.withdrawLiquidity(address(usdt), LIQ, admin);
        _mint(usdc, alice, 10e6);
        vm.startPrank(alice);
        usdc.approve(address(adapter), 10e6);
        vm.expectRevert(
            abi.encodeWithSelector(MockStableSwapAdapter.InsufficientLiquidity.selector, address(usdt), 0, 9_995_000)
        );
        adapter.swapExactIn(address(usdc), address(usdt), 10e6, 0, bob);
        vm.stopPrank();
    }

    function test_RevertSwapExactIn_NoAllowance() public {
        _mint(usdc, alice, 10e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(adapter), 0, 10e6));
        adapter.swapExactIn(address(usdc), address(usdt), 10e6, 0, bob);
    }

    function test_RevertSwapExactIn_FeeOnTransferInput() public {
        TestToken fee = new TestToken(6, 100);
        MockStableSwapAdapter a = new MockStableSwapAdapter(admin, _toks(address(fee), address(usdt)));
        usdt.mint(address(a), 5_000e6);
        fee.mint(alice, 100e6);
        vm.startPrank(alice);
        fee.approve(address(a), 100e6);
        vm.expectRevert(MockStableSwapAdapter.UnexpectedTransferAmount.selector);
        a.swapExactIn(address(fee), address(usdt), 100e6, 0, bob);
        vm.stopPrank();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {MockStableSwapAdapter} from "../MockStableSwapAdapter.sol";
import {TestToken} from "../test-helpers/UniStableMocks.sol";

contract UniStableFuzzTest is UniStableTestBase {
    uint256 internal constant MAX_AMT = 900_000e6;

    function _fund(address who, uint256 amt) internal {
        deal(address(usdc), who, amt);
    }

    function _expectedOut(uint256 amtIn, uint256 rate, uint256 fee) internal pure returns (uint256) {
        return ((amtIn * rate) / 10_000 * (10_000 - fee)) / 10_000;
    }

    // ---------------------------------------------------------------- deposit
    function testFuzz_Deposit_CreditsExactlyAmount(address from, bytes32 acc, uint256 amt) public {
        vm.assume(from != address(0) && from != address(hub));
        amt = bound(amt, 1, MAX_AMT);
        _fund(from, amt);
        vm.startPrank(from);
        usdc.approve(address(hub), amt);
        hub.depositFor(acc, address(usdc), amt);
        vm.stopPrank();
        assertEq(hub.accountBalance(acc, address(usdc)), amt);
        assertEq(hub.totalLiabilities(address(usdc)), amt);
        assertEq(usdc.balanceOf(address(hub)), amt);
        assertEq(usdc.balanceOf(from), 0);
    }

    function testFuzz_Deposit_TwoAccountsSumToLiabilities(uint256 a, uint256 b) public {
        a = bound(a, 1, MAX_AMT);
        b = bound(b, 1, MAX_AMT);
        _fund(alice, a);
        _fund(bob, b);
        vm.startPrank(alice);
        usdc.approve(address(hub), a);
        hub.depositFor(ACC_A, address(usdc), a);
        vm.stopPrank();
        vm.startPrank(bob);
        usdc.approve(address(hub), b);
        hub.depositFor(ACC_B, address(usdc), b);
        vm.stopPrank();
        assertEq(hub.accountBalance(ACC_A, address(usdc)) + hub.accountBalance(ACC_B, address(usdc)), a + b);
        assertEq(hub.totalLiabilities(address(usdc)), a + b);
    }

    function testFuzz_Deposit_FeeTokenCreditsReceived(uint256 amt, uint256 feeBps) public {
        amt = bound(amt, 100, MAX_AMT);
        feeBps = bound(feeBps, 1, 5_000);
        TestToken t = new TestToken(6, feeBps);
        vm.prank(admin);
        hub.setSupportedToken(address(t), true);
        t.mint(alice, amt);
        vm.startPrank(alice);
        t.approve(address(hub), amt);
        hub.depositFor(ACC_A, address(t), amt);
        vm.stopPrank();
        uint256 expected = amt - (amt * feeBps) / 10_000;
        assertEq(t.balanceOf(address(hub)), expected);
        assertEq(hub.accountBalance(ACC_A, address(t)), expected);
        assertEq(hub.totalLiabilities(address(t)), expected);
    }

    // ---------------------------------------------------------------- payout
    function testFuzz_Payout_DebitsExactly(uint256 dep, uint256 out, address to) public {
        vm.assume(to != address(0) && to != address(hub));
        dep = bound(dep, 1, MAX_AMT);
        out = bound(out, 1, dep);
        _fund(alice, dep);
        vm.startPrank(alice);
        usdc.approve(address(hub), dep);
        hub.depositFor(ACC_A, address(usdc), dep);
        vm.stopPrank();
        uint256 toBefore = usdc.balanceOf(to);
        _payout(ACC_A, usdc, to, out);
        assertEq(usdc.balanceOf(to), toBefore + out);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), dep - out);
        assertEq(hub.totalLiabilities(address(usdc)), dep - out);
        assertEq(usdc.balanceOf(address(hub)), dep - out);
    }

    function testFuzz_Payout_OverdrawReverts(uint256 dep, uint256 extra) public {
        dep = bound(dep, 1, MAX_AMT);
        extra = bound(extra, 1, MAX_AMT);
        _fund(alice, dep);
        vm.startPrank(alice);
        usdc.approve(address(hub), dep);
        hub.depositFor(ACC_A, address(usdc), dep);
        vm.stopPrank();
        _deposit(bob, ACC_B, usdc, 1_000e6); // other accounts' funds must not be reachable
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(
                UniStableHub.InsufficientAccountBalance.selector, ACC_A, address(usdc), dep, dep + extra
            )
        );
        hub.payout(ACC_A, address(usdc), carol, dep + extra);
    }

    // ---------------------------------------------------------------- route / swap fee math
    function testFuzz_Route_AccountingMatchesFeeFormula(uint256 amtIn, uint256 rate, uint256 fee) public {
        amtIn = bound(amtIn, 10_000, MAX_AMT);
        rate = bound(rate, 9_000, 11_000);
        fee = bound(fee, 0, 100);
        vm.startPrank(admin);
        adapter.setRateBps(address(usdc), address(usdt), rate);
        adapter.setFeeBps(fee);
        vm.stopPrank();
        _fund(alice, amtIn);
        vm.startPrank(alice);
        usdc.approve(address(hub), amtIn);
        hub.depositFor(ACC_A, address(usdc), amtIn);
        vm.stopPrank();

        uint256 expected = _expectedOut(amtIn, rate, fee);
        assertEq(adapter.quote(address(usdc), address(usdt), amtIn), expected);
        _route(ACC_A, usdc, usdt, amtIn, expected);

        assertEq(hub.accountBalance(ACC_A, address(usdc)), 0);
        assertEq(hub.accountBalance(ACC_A, address(usdt)), expected);
        assertEq(hub.totalLiabilities(address(usdc)), 0);
        assertEq(hub.totalLiabilities(address(usdt)), expected);
        assertEq(usdt.balanceOf(address(hub)), expected);
        assertEq(usdc.balanceOf(address(adapter)), LIQ + amtIn);
        assertEq(usdt.balanceOf(address(adapter)), LIQ - expected);
    }

    function testFuzz_Route_MinOutBoundary(uint256 amtIn, uint256 rate) public {
        amtIn = bound(amtIn, 10_000, 100_000e6);
        rate = bound(rate, 9_000, 11_000);
        vm.prank(admin);
        adapter.setRateBps(address(usdc), address(usdt), rate);
        _fund(alice, amtIn);
        vm.startPrank(alice);
        usdc.approve(address(hub), amtIn);
        hub.depositFor(ACC_A, address(usdc), amtIn);
        vm.stopPrank();
        uint256 expected = _expectedOut(amtIn, rate, 5);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(MockStableSwapAdapter.Slippage.selector, expected, expected + 1));
        hub.route(ACC_A, address(usdc), address(usdt), amtIn, expected + 1);

        _route(ACC_A, usdc, usdt, amtIn, expected); // exact minimum is accepted
        assertEq(hub.accountBalance(ACC_A, address(usdt)), expected);
    }

    function testFuzz_Route_PartialLeavesRemainderAndSolvency(uint256 dep, uint256 part) public {
        dep = bound(dep, 20_000, MAX_AMT);
        part = bound(part, 10_000, dep);
        _fund(alice, dep);
        vm.startPrank(alice);
        usdc.approve(address(hub), dep);
        hub.depositFor(ACC_A, address(usdc), dep);
        vm.stopPrank();
        _route(ACC_A, usdc, usdt, part, 0);
        assertEq(hub.accountBalance(ACC_A, address(usdc)), dep - part);
        assertTrue(_solvent(usdc));
        assertTrue(_solvent(usdt));
    }

    function testFuzz_Route_RoundTripNeverProfits(uint256 amtIn) public {
        amtIn = bound(amtIn, 100_000, 400_000e6);
        _fund(alice, amtIn);
        vm.startPrank(alice);
        usdc.approve(address(hub), amtIn);
        hub.depositFor(ACC_A, address(usdc), amtIn);
        vm.stopPrank();
        _route(ACC_A, usdc, usdt, amtIn, 0);
        uint256 mid = hub.accountBalance(ACC_A, address(usdt));
        _route(ACC_A, usdt, usdc, mid, 0);
        assertLe(hub.accountBalance(ACC_A, address(usdc)), amtIn);
        assertTrue(_solvent(usdc) && _solvent(usdt));
    }

    function testFuzz_Quote_MatchesFormulaAndMonotonic(uint256 a, uint256 b, uint256 rate, uint256 fee) public {
        a = bound(a, 1, 1_000_000e6);
        b = bound(b, a, 1_000_000e6);
        rate = bound(rate, 9_000, 11_000);
        fee = bound(fee, 0, 100);
        vm.startPrank(admin);
        adapter.setRateBps(address(usdc), address(usdt), rate);
        adapter.setFeeBps(fee);
        vm.stopPrank();
        assertEq(adapter.quote(address(usdc), address(usdt), a), _expectedOut(a, rate, fee));
        assertLe(adapter.quote(address(usdc), address(usdt), a), adapter.quote(address(usdc), address(usdt), b));
        // output never exceeds the unfee'd rate-adjusted value
        assertLe(adapter.quote(address(usdc), address(usdt), b), (b * rate) / 10_000);
    }

    function testFuzz_Quote_ZeroFeeUnitRateIsIdentity(uint256 amt) public {
        amt = bound(amt, 1, type(uint128).max);
        vm.prank(admin);
        adapter.setFeeBps(0);
        assertEq(adapter.quote(address(usdc), address(usdt), amt), amt);
    }

    function testFuzz_Quote_DecimalScaling(uint256 amt6, uint256 amt18, uint256 fee) public {
        amt6 = bound(amt6, 1, 1e18);
        amt18 = bound(amt18, 1e12, 1e30);
        fee = bound(fee, 0, 100);
        TestToken t18 = new TestToken(18, 0);
        MockStableSwapAdapter a = new MockStableSwapAdapter(admin, _toks(address(usdc), address(t18)));
        vm.prank(admin);
        a.setFeeBps(fee);
        assertEq(a.quote(address(usdc), address(t18), amt6), (amt6 * 1e12 * (10_000 - fee)) / 10_000);
        assertEq(a.quote(address(t18), address(usdc), amt18), ((amt18 / 1e12) * (10_000 - fee)) / 10_000);
    }

    // ---------------------------------------------------------------- mixed sequence
    function testFuzz_Sequence_ConservationAcrossAccounts(uint256 d1, uint256 d2, uint256 p1, uint256 r2) public {
        d1 = bound(d1, 1_000_000, 100_000e6);
        d2 = bound(d2, 1_000_000, 100_000e6);
        _fund(alice, d1 + d2);
        vm.startPrank(alice);
        usdc.approve(address(hub), d1 + d2);
        hub.depositFor(ACC_A, address(usdc), d1);
        hub.depositFor(ACC_B, address(usdc), d2);
        vm.stopPrank();
        p1 = bound(p1, 1, d1);
        r2 = bound(r2, 100_000, d2);
        _payout(ACC_A, usdc, bob, p1);
        _route(ACC_B, usdc, usdt, r2, 0);
        uint256 usdcSum = hub.accountBalance(ACC_A, address(usdc)) + hub.accountBalance(ACC_B, address(usdc));
        uint256 usdtSum = hub.accountBalance(ACC_A, address(usdt)) + hub.accountBalance(ACC_B, address(usdt));
        assertEq(usdcSum, hub.totalLiabilities(address(usdc)));
        assertEq(usdtSum, hub.totalLiabilities(address(usdt)));
        assertEq(usdcSum, d1 + d2 - p1 - r2);
        assertTrue(_solvent(usdc) && _solvent(usdt));
    }
}

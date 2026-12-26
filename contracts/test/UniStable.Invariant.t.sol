// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {UniStableTestBase} from "./UniStable.Base.t.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {DepositForwarderFactory} from "../DepositForwarderFactory.sol";
import {MockStableSwapAdapter} from "../MockStableSwapAdapter.sol";
import {MockUSDT} from "../MockUSDT.sol";

/// @dev Bounded action surface for the invariant fuzzer. Every action is expected to succeed.
contract UniStableHandler is Test {
    UniStableHub public hub;
    DepositForwarderFactory public factory;
    MockStableSwapAdapter public adapter;
    MockUSDT[2] public tokens;
    address public operator;
    address public adapterOwner;

    bytes32[3] public accounts = [keccak256("h-acct-0"), keccak256("h-acct-1"), keccak256("h-acct-2")];
    uint256 public calls;

    constructor(
        UniStableHub hub_,
        DepositForwarderFactory factory_,
        MockStableSwapAdapter adapter_,
        MockUSDT usdc_,
        MockUSDT usdt_,
        address operator_,
        address adapterOwner_
    ) {
        hub = hub_;
        factory = factory_;
        adapter = adapter_;
        tokens[0] = usdc_;
        tokens[1] = usdt_;
        operator = operator_;
        adapterOwner = adapterOwner_;
    }

    function accountSum(uint256 t) external view returns (uint256 s) {
        for (uint256 i; i < accounts.length; ++i) {
            s += hub.accountBalance(accounts[i], address(tokens[t]));
        }
    }

    function deposit(uint256 t, uint256 a, uint256 amt) external {
        t %= 2;
        amt = bound(amt, 1, 10_000e6);
        bytes32 acc = accounts[a % 3];
        MockUSDT tok = tokens[t];
        tok.mint(address(this), amt);
        tok.approve(address(hub), amt);
        hub.depositFor(acc, address(tok), amt);
        calls++;
    }

    function forwardDeposit(uint256 t, uint256 a, uint256 amt) external {
        t %= 2;
        amt = bound(amt, 1, 10_000e6);
        bytes32 acc = accounts[a % 3];
        MockUSDT tok = tokens[t];
        tok.mint(factory.predict(acc), amt); // funds land BEFORE the clone may exist
        factory.sweep(acc, address(tok));
        calls++;
    }

    function payout(uint256 t, uint256 a, uint256 amt, address to) external {
        t %= 2;
        bytes32 acc = accounts[a % 3];
        MockUSDT tok = tokens[t];
        uint256 bal = hub.accountBalance(acc, address(tok));
        if (bal == 0) return;
        amt = bound(amt, 1, bal);
        if (to == address(0) || to == address(hub)) to = address(0xBEEF);
        vm.prank(operator);
        hub.payout(acc, address(tok), to, amt);
        calls++;
    }

    function route(uint256 t, uint256 a, uint256 amt) external {
        t %= 2;
        bytes32 acc = accounts[a % 3];
        MockUSDT tin = tokens[t];
        MockUSDT tout = tokens[1 - t];
        uint256 bal = hub.accountBalance(acc, address(tin));
        if (bal < 10_000) return; // keep quote non-zero
        amt = bound(amt, 10_000, bal);
        if (adapter.quote(address(tin), address(tout), amt) > tout.balanceOf(address(adapter))) return;
        vm.prank(operator);
        hub.route(acc, address(tin), address(tout), amt, 0);
        calls++;
    }

    function donate(uint256 t, uint256 amt) external {
        t %= 2;
        amt = bound(amt, 1, 10_000e6);
        tokens[t].mint(address(hub), amt); // unsolicited surplus
        calls++;
    }

    function setPricing(uint256 rate, uint256 fee) external {
        rate = bound(rate, 9_000, 11_000);
        fee = bound(fee, 0, 100);
        vm.startPrank(adapterOwner);
        adapter.setRateBps(address(tokens[0]), address(tokens[1]), rate);
        adapter.setRateBps(address(tokens[1]), address(tokens[0]), 20_000 - rate);
        adapter.setFeeBps(fee);
        vm.stopPrank();
        calls++;
    }
}

contract UniStableInvariantTest is UniStableTestBase {
    UniStableHandler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new UniStableHandler(hub, factory, adapter, usdc, usdt, operator, admin);
        targetContract(address(handler));
        bytes4[] memory sel = new bytes4[](6);
        sel[0] = UniStableHandler.deposit.selector;
        sel[1] = UniStableHandler.forwardDeposit.selector;
        sel[2] = UniStableHandler.payout.selector;
        sel[3] = UniStableHandler.route.selector;
        sel[4] = UniStableHandler.donate.selector;
        sel[5] = UniStableHandler.setPricing.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
    }

    /// PROPERTY (requested): the hub always holds at least what it owes.
    function invariant_HubBalanceCoversLiabilities() public view {
        assertGe(usdc.balanceOf(address(hub)), hub.totalLiabilities(address(usdc)));
        assertGe(usdt.balanceOf(address(hub)), hub.totalLiabilities(address(usdt)));
    }

    /// PROPERTY: the sum of per-account balances equals the liability counter, per token.
    function invariant_AccountBalancesSumToLiabilities() public view {
        assertEq(handler.accountSum(0), hub.totalLiabilities(address(usdc)));
        assertEq(handler.accountSum(1), hub.totalLiabilities(address(usdt)));
    }

    /// PROPERTY: the hub never holds an allowance-style dangling approval to the adapter.
    function invariant_NoResidualAdapterAllowance() public view {
        assertEq(usdc.allowance(address(hub), address(adapter)), 0);
        assertEq(usdt.allowance(address(hub), address(adapter)), 0);
    }
}

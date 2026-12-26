// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {UniStableHub} from "../UniStableHub.sol";
import {DepositForwarder} from "../DepositForwarder.sol";
import {DepositForwarderFactory} from "../DepositForwarderFactory.sol";
import {MockStableSwapAdapter} from "../MockStableSwapAdapter.sol";
import {MockUSDT} from "../MockUSDT.sol";
import {IStableSwapAdapter} from "../interfaces/IStableSwapAdapter.sol";

abstract contract UniStableTestBase is Test {
    address internal admin = makeAddr("admin");
    address internal operator = makeAddr("operator");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    MockUSDT internal usdc; // 6-decimal MockUSDT used as "USDC"
    MockUSDT internal usdt; // 6-decimal MockUSDT used as "USDT"
    MockStableSwapAdapter internal adapter;
    UniStableHub internal hub;
    DepositForwarderFactory internal factory;

    bytes32 internal constant ACC_A = keccak256("acct-A");
    bytes32 internal constant ACC_B = keccak256("acct-B");
    uint256 internal constant LIQ = 1_000_000e6;

    function setUp() public virtual {
        usdc = new MockUSDT();
        usdt = new MockUSDT();
        address[] memory toks = _toks(address(usdc), address(usdt));
        adapter = new MockStableSwapAdapter(admin, toks);
        hub = new UniStableHub(admin, operator, toks, IStableSwapAdapter(address(adapter)));
        factory = new DepositForwarderFactory(address(hub));

        // Pre-fund venue liquidity in both tokens.
        _mint(usdc, address(this), LIQ);
        _mint(usdt, address(this), LIQ);
        usdc.approve(address(adapter), LIQ);
        usdt.approve(address(adapter), LIQ);
        adapter.fundLiquidity(address(usdc), LIQ);
        adapter.fundLiquidity(address(usdt), LIQ);
    }

    function _toks(address a, address b) internal pure returns (address[] memory t) {
        t = new address[](2);
        t[0] = a;
        t[1] = b;
    }

    /// @dev MockUSDT caps each mint call at 10_000e6, so mint in chunks.
    function _mint(MockUSDT t, address to, uint256 amt) internal {
        while (amt > 0) {
            uint256 c = amt > 10_000e6 ? 10_000e6 : amt;
            t.mint(to, c);
            amt -= c;
        }
    }

    function _deposit(address from, bytes32 acc, MockUSDT t, uint256 amt) internal {
        _mint(t, from, amt);
        vm.startPrank(from);
        t.approve(address(hub), amt);
        hub.depositFor(acc, address(t), amt);
        vm.stopPrank();
    }

    function _payout(bytes32 acc, MockUSDT t, address to, uint256 amt) internal {
        vm.prank(operator);
        hub.payout(acc, address(t), to, amt);
    }

    function _route(bytes32 acc, MockUSDT tin, MockUSDT tout, uint256 amtIn, uint256 minOut) internal {
        vm.prank(operator);
        hub.route(acc, address(tin), address(tout), amtIn, minOut);
    }

    function _solvent(MockUSDT t) internal view returns (bool) {
        return t.balanceOf(address(hub)) >= hub.totalLiabilities(address(t));
    }
}

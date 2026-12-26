// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IStableSwapAdapter} from "../interfaces/IStableSwapAdapter.sol";
import {IUniStableHub} from "../interfaces/IUniStableHub.sol";

/// @dev TEST ONLY. Free-mint token with configurable decimals, optional transfer fee, and open burn.
contract TestToken is ERC20 {
    uint8 private immutable _dec;
    uint256 public immutable feeBps;

    constructor(uint8 dec_, uint256 feeBps_) ERC20("Test Token", "TT") {
        _dec = dec_;
        feeBps = feeBps_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external {
        _burn(from, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (feeBps != 0 && from != address(0) && to != address(0)) {
            uint256 fee = (value * feeBps) / 10_000;
            super._update(from, address(0), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @dev TEST ONLY. Adapter whose behaviour is scripted by the test to simulate misbehaving venues.
contract ScriptedAdapter is IStableSwapAdapter {
    uint256 public pullBps = 10_000; // share of amountIn actually pulled from the caller
    uint256 public outAmount; // fixed amount of tokenOut sent to the recipient
    uint256 public refundIn; // amount of tokenIn sent back to the recipient
    bool public reenter; // try to re-enter the hub during the swap

    function setScript(uint256 pullBps_, uint256 outAmount_, uint256 refundIn_, bool reenter_) external {
        pullBps = pullBps_;
        outAmount = outAmount_;
        refundIn = refundIn_;
        reenter = reenter_;
    }

    function quote(address, address, uint256) external view returns (uint256) {
        return outAmount;
    }

    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, uint256, address recipient)
        external
        returns (uint256)
    {
        if (reenter) IUniStableHub(msg.sender).depositFor(bytes32(0), tokenIn, 1);
        uint256 pull = (amountIn * pullBps) / 10_000;
        if (pull != 0) IERC20(tokenIn).transferFrom(msg.sender, address(this), pull);
        if (refundIn != 0) IERC20(tokenIn).transfer(recipient, refundIn);
        if (outAmount != 0) IERC20(tokenOut).transfer(recipient, outAmount);
        return outAmount;
    }
}

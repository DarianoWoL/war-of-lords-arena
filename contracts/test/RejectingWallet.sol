// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Test helper only: a wallet without receive(), i.e. it can not be paid.
contract RejectingWallet {
    function run(address target, bytes calldata data) external {
        (bool ok,) = target.call(data);
        require(ok, "call failed");
    }
}

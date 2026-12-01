// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title IERC1056: the part of the ERC-1056 registry (EthereumDIDRegistry) that
///        the other contracts of the library read.
/// @notice A did:ethr names an Ethereum address, its *identity*. The identity is
///         controlled by its *owner*: the identity itself until an owner change
///         (`changeOwner`), for example after a key rotation.
interface IERC1056 {
    /// @notice The address that currently controls `identity`.
    function identityOwner(address identity) external view returns (address);
}

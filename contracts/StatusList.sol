// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC1056} from "./IERC1056.sol";

/// @title StatusList: a minimal on-chain status list for credentials.
/// @notice Every issuer owns one bitstring, keyed by its ERC-1056 identity: the
///         address its did:ethr names. Bit `index` of the bitstring is the status
///         of the credential whose `credentialStatus.statusListIndex` is `index`:
///         0 means valid, 1 means revoked. The same list serves every kind of
///         credential an identity issues: skill credentials, delegations,
///         endorsements, rulings.
///
///         Only the current owner of the identity in the ERC-1056 registry can
///         change its bits. The list stays the same after an owner change, so
///         a verifier that derives the identity from the issuer's DID keeps
///         reading the right bits, and the new owner can still revoke what the
///         old key issued. Anyone can read any bit.
/// @dev This is the on-chain counterpart of the W3C Bitstring Status List: the
///      bitstring is stored as 256-bit words instead of a compressed, encoded
///      list published at a URL.
contract StatusList {
    /// @notice The ERC-1056 registry that says who owns each identity.
    IERC1056 public immutable registry;

    /// @dev identity => word index => 256 status bits
    mapping(address => mapping(uint256 => uint256)) private words;

    /// @notice Emitted every time a bit is set, by the identity's owner at that time.
    event StatusChanged(address indexed identity, uint256 indexed index, bool value, address owner);

    /// @notice The caller is not the owner of the identity whose list it tried to change.
    error NotIdentityOwner(address identity, address caller);

    constructor(IERC1056 registry_) {
        registry = registry_;
    }

    /// @notice Sets bit `index` of `identity`'s bitstring to `value`.
    /// @param identity the ERC-1056 identity of the issuer
    /// @param index the status list index of the credential
    /// @param value true to revoke, false to restore
    function setStatus(address identity, uint256 index, bool value) external {
        if (registry.identityOwner(identity) != msg.sender) revert NotIdentityOwner(identity, msg.sender);
        uint256 word = index >> 8;
        uint256 mask = uint256(1) << (index & 0xff);
        if (value) {
            words[identity][word] |= mask;
        } else {
            words[identity][word] &= ~mask;
        }
        emit StatusChanged(identity, index, value, msg.sender);
    }

    /// @notice Returns bit `index` of `identity`'s bitstring (true = revoked).
    function getStatus(address identity, uint256 index) external view returns (bool) {
        return (words[identity][index >> 8] >> (index & 0xff)) & 1 == 1;
    }

    /// @notice Returns the 256 bits of `identity`'s bitstring starting at bit `word * 256`.
    function getWord(address identity, uint256 word) external view returns (uint256) {
        return words[identity][word];
    }
}

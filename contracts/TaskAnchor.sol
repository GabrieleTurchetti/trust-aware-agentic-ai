// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC1056} from "./IERC1056.sol";

/// @title TaskAnchor: the on-chain anchor of a task's audit log.
/// @notice At the end of a task, the coordinator writes the Merkle root of the
///         task's signed log, once. The anchor gives the root a trusted time
///         and order: whatever the root commits to existed at that block, and
///         nobody can replace it later, the coordinator included.
///
///         The root is written on behalf of an ERC-1056 identity (the
///         coordinator's did:ethr), by the current owner of that identity,
///         in that identity's own space: anchors are keyed by (identity,
///         taskId), so a participant who learns the task id cannot take the
///         coordinator's place by anchoring first. Verifiers read the anchor
///         of the identity they expect. The log itself, its leaves and the
///         co-signatures of the participants stay off-chain.
contract TaskAnchor {
    struct Anchor {
        bytes32 root;
        uint64 blockNumber;
        uint64 timestamp;
    }

    /// @notice The ERC-1056 registry that says who owns each identity.
    IERC1056 public immutable registry;

    /// @dev identity => taskId => anchor
    mapping(address => mapping(bytes32 => Anchor)) private anchors;

    /// @notice Emitted once per identity and task.
    event TaskAnchored(bytes32 indexed taskId, bytes32 root, address indexed identity, address owner);

    /// @notice The caller is not the owner of the identity it anchors for.
    error NotIdentityOwner(address identity, address caller);
    /// @notice The identity already anchored this task: roots are written once.
    error AlreadyAnchored(address identity, bytes32 taskId);
    /// @notice The zero root is reserved for "not anchored".
    error EmptyRoot();

    constructor(IERC1056 registry_) {
        registry = registry_;
    }

    /// @notice Anchors `root` as the root of task `taskId`, on behalf of `identity`.
    function anchor(bytes32 taskId, bytes32 root, address identity) external {
        if (registry.identityOwner(identity) != msg.sender) revert NotIdentityOwner(identity, msg.sender);
        if (root == bytes32(0)) revert EmptyRoot();
        if (anchors[identity][taskId].root != bytes32(0)) revert AlreadyAnchored(identity, taskId);
        anchors[identity][taskId] = Anchor(root, uint64(block.number), uint64(block.timestamp));
        emit TaskAnchored(taskId, root, identity, msg.sender);
    }

    /// @notice The anchor `identity` wrote for `taskId`; `root` is zero when there is none.
    function getAnchor(address identity, bytes32 taskId) external view returns (bytes32 root, uint64 blockNumber, uint64 timestamp) {
        Anchor storage a = anchors[identity][taskId];
        return (a.root, a.blockNumber, a.timestamp);
    }
}

// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC1056} from "./IERC1056.sol";

/// @title RulingRegistry: the on-chain record of arbiters' rulings.
/// @notice After a dispute, the arbiter issues a ruling credential to the
///         parties, off-chain, then publishes here a record of it: who was
///         ruled about (the agent), the issuer of the agent's skill credential,
///         the skill, a commitment to the task, the hash of the credential and
///         whether the agent was at fault. Verifiers read these records when
///         they score an agent, and decide themselves how much each one counts,
///         by how much they trust its arbiter: the contract does not judge
///         arbiters, and any identity can publish rulings as itself.
///
///         A record is written on behalf of an ERC-1056 identity (the
///         arbiter's did:ethr), by the current owner of that identity, once per
///         ruling credential. Only the arbiter's current owner can revoke it.
///         Records live in contract state, and verifiers read them from state,
///         never from event logs: nodes may drop old logs (EIP-4444).
///
///         Nothing personal is written: no task id (only a salted commitment to
///         it, `task`), no address of the user or of the user's assistant, no
///         evidence. The agent, its issuer and the arbiter are public
///         identities that want to be found.
contract RulingRegistry {
    struct Ruling {
        address arbiter;
        address agent;
        address issuer;
        /// @dev keccak256 of the skill name, e.g. keccak256("hotel-booking")
        bytes32 skill;
        /// @dev keccak256(abi.encodePacked(taskId, salt)); the salt stays off-chain
        bytes32 task;
        bool agentAtFault;
        bool revoked;
        uint64 timestamp;
        uint64 blockNumber;
    }

    /// @notice The ERC-1056 registry that says who owns each identity.
    IERC1056 public immutable registry;

    /// @dev rulingHash => ruling; a zero arbiter means "no such ruling"
    mapping(bytes32 => Ruling) private rulings;
    /// @dev keccak256(abi.encode(agent, skill)) => ruling hashes, in publication order
    mapping(bytes32 => bytes32[]) private byAgent;
    /// @dev keccak256(abi.encode(issuer, skill)) => ruling hashes, in publication order
    mapping(bytes32 => bytes32[]) private byIssuer;

    /// @notice Emitted once per ruling credential.
    event RulingPublished(
        bytes32 indexed rulingHash,
        address indexed arbiter,
        address indexed agent,
        address issuer,
        bytes32 skill,
        bytes32 task,
        bool agentAtFault
    );
    /// @notice Emitted when the arbiter's owner revokes a ruling.
    event RulingRevoked(bytes32 indexed rulingHash, address indexed arbiter, address owner);

    /// @notice The caller is not the owner of the arbiter identity it acts for.
    error NotIdentityOwner(address identity, address caller);
    /// @notice A record with this ruling hash exists already: records are written once.
    error AlreadyPublished(bytes32 rulingHash);
    /// @notice No record has this ruling hash.
    error UnknownRuling(bytes32 rulingHash);
    /// @notice The ruling is revoked already.
    error AlreadyRevoked(bytes32 rulingHash);
    /// @notice The zero hash is reserved for "no ruling".
    error EmptyRulingHash();

    constructor(IERC1056 registry_) {
        registry = registry_;
    }

    /// @notice Publishes the record of a ruling, on behalf of the arbiter identity `arbiter`.
    /// @param arbiter the ERC-1056 identity of the arbiter; the caller must be its current owner
    /// @param agent the identity of the agent ruled about
    /// @param issuer the identity of the issuer of the agent's skill credential
    /// @param skill keccak256 of the skill name
    /// @param task keccak256(abi.encodePacked(taskId, salt)), with a random 32-byte salt
    /// @param rulingHash keccak256 of the ruling credential (the JWT string)
    /// @param agentAtFault the outcome of the ruling
    function publish(
        address arbiter,
        address agent,
        address issuer,
        bytes32 skill,
        bytes32 task,
        bytes32 rulingHash,
        bool agentAtFault
    ) external {
        if (registry.identityOwner(arbiter) != msg.sender) revert NotIdentityOwner(arbiter, msg.sender);
        if (rulingHash == bytes32(0)) revert EmptyRulingHash();
        if (rulings[rulingHash].arbiter != address(0)) revert AlreadyPublished(rulingHash);
        rulings[rulingHash] = Ruling({
            arbiter: arbiter,
            agent: agent,
            issuer: issuer,
            skill: skill,
            task: task,
            agentAtFault: agentAtFault,
            revoked: false,
            timestamp: uint64(block.timestamp),
            blockNumber: uint64(block.number)
        });
        byAgent[keccak256(abi.encode(agent, skill))].push(rulingHash);
        byIssuer[keccak256(abi.encode(issuer, skill))].push(rulingHash);
        emit RulingPublished(rulingHash, arbiter, agent, issuer, skill, task, agentAtFault);
    }

    /// @notice Revokes a ruling. Only the current owner of the ruling's arbiter identity can.
    function revoke(bytes32 rulingHash) external {
        Ruling storage ruling = rulings[rulingHash];
        address arbiter = ruling.arbiter;
        if (arbiter == address(0)) revert UnknownRuling(rulingHash);
        if (registry.identityOwner(arbiter) != msg.sender) revert NotIdentityOwner(arbiter, msg.sender);
        if (ruling.revoked) revert AlreadyRevoked(rulingHash);
        ruling.revoked = true;
        emit RulingRevoked(rulingHash, arbiter, msg.sender);
    }

    /// @notice The record of a ruling; its `arbiter` is zero when there is none.
    function getRuling(bytes32 rulingHash) external view returns (Ruling memory) {
        return rulings[rulingHash];
    }

    /// @notice The hashes of the rulings about `agent` for `skill`, in publication order.
    function rulingsByAgent(address agent, bytes32 skill) external view returns (bytes32[] memory) {
        return byAgent[keccak256(abi.encode(agent, skill))];
    }

    /// @notice The hashes of the rulings about agents certified by `issuer` for `skill`, in publication order.
    function rulingsByIssuer(address issuer, bytes32 skill) external view returns (bytes32[] memory) {
        return byIssuer[keccak256(abi.encode(issuer, skill))];
    }
}

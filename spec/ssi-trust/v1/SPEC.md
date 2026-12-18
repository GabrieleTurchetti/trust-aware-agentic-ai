# SSI Trust Extension for A2A, version 1

| | |
|---|---|
| Extension URI | `https://example.org/a2a/ext/ssi-trust/v1` (placeholder: the final URL is set in `EXTENSION_URI`, [`src/cards.ts`](../../../src/cards.ts), and should point to this document) |
| Status | Draft |
| A2A version | 0.3, the version of the A2A SDK and of ADK used by the reference implementation; [section 16](#16-a2a-10) lists what changes with A2A 1.0 |
| Reference implementation | the library `trust-aware-agentic-ai` of this repository ([`src/`](../../../src/)), and its example [`examples/trip_planner`](../../../examples/trip_planner/) |

The key words MUST, MUST NOT, SHOULD and MAY are to be read as in RFC 2119.

## 1. Overview

An Agent Card is a self-declaration: nothing in A2A proves that an agent is who it says, that it holds the skills it lists, or that whoever calls it acts for anyone. This extension adds:

1. **Identity.** Every agent has a DID. Its card names the DID and is signed with a key of that DID, and the DID document points back to the card.
2. **Mutual verification.** The client challenges the server, which presents its credentials in a Verifiable Presentation signed over the client's nonce. The client's requests are signed over a nonce of the server.
3. **Trust in issuers.** A valid credential is not enough: each verifier scores the credential's issuer in its own Web of Trust, from its own anchors, and compares the score with the bar of the action's level of risk.
4. **Delegation chains.** A request to act for a person carries a chain of delegation credentials from that person (the principal), each one narrowing the one before it under the rules the server publishes.
5. **A signed, anchored log.** Every message of a task is a signed leaf. Both sides of a conversation keep the same Merkle tree, each server signs its root, the client builds the task tree, the servers co-sign its root and the client anchors it on-chain. One message can later be proven to a third party (an arbiter) without revealing anything else.
6. **Arbiters and rulings.** The principal's mandate lists the arbiters it accepts for disputes, and an agent's card lists the arbiters the agent accepts. A ruling against an agent is a credential whose record is published on-chain. The record lowers the agent's score for every verifier that trusts the arbiter.

The design rule: **the model reads the context, the rule decides.**

- A language model may extract facts from the principal's words.
- Deterministic code computes the levels of risk, the bars, the scores and every security decision.
- Nothing that can loosen security comes from natural language. A restriction may, after the principal confirms it.

Nothing in this extension depends on a model, and nothing a model writes can skip a check.

## 2. Conventions

| Item | Convention |
|---|---|
| DIDs | `did:ethr`, on a chain with an ERC-1056 registry. The verification method of a DID made of a public key is `#controllerKey`. |
| Signatures | JWS with `alg` `ES256K`. The protected header carries `kid`, the DID URL of the signing key. The signature verifies with the key the DID document lists for the purpose: `authentication` for task requests, `assertionMethod` for everything else. |
| Credentials | W3C Verifiable Credentials 1.1, JWT proof format (`application/vc+jwt`), signed by the issuer's controller key. |
| Canonical JSON | JCS (RFC 8785). |
| Content hashes | base64url (no padding) of SHA-256: credential and delegation hashes (`jwtHash`: SHA-256 of the JWT's ASCII bytes), payload hashes. |
| Tree hashes | `0x` followed by 64 lower-case hex digits, the form of a Solidity `bytes32`: leaf hashes, roots, proof elements. |
| Times | JWT claims in seconds since the epoch; dates as `YYYY-MM-DD`. |
| Task ids | 32 bytes, `0x` followed by 64 hex digits, random. |

## 3. URI and versioning

The extension URI identifies the extension in the Agent Card (`capabilities.extensions[].uri`), in the activation header, and as the key of its messages in the A2A `metadata`. It ends in `/v1`. Once this document leaves draft status, a version that is not backward compatible gets a new URI ending in `/v2`, while additions that old implementations can ignore keep the URI. While it is a draft, the URI stays `/v1`. This revision of the draft replaces two parts of the previous one:

- the trust-threshold constraints are replaced by levels of risk;
- the `DisputeRulingCredential` is replaced by the `RulingCredential` and its on-chain record.

## 4. Declaration in the Agent Card

### 4.1 The extension entry

```json
{
  "uri": "https://example.org/a2a/ext/ssi-trust/v1",
  "description": "DID binding, VP exchange and delegation chains",
  "required": true,
  "params": {
    "did": "did:ethr:development:0x02…",
    "credentialFormats": ["application/vc+jwt"],
    "attestedSkills": ["hotel-booking"],
    "callerRequirements": {
      "signedRequests": true,
      "delegatedActions": ["hotel.reserve"],
      "delegationFormats": ["application/vc+jwt"],
      "maxDelegationDepth": 2
    },
    "actions": {
      "hotel.reserve": {
        "description": "Reserves a hotel room for the traveller",
        "constraints": {
          "traveller": { "rule": "equal", "type": "string" },
          "city": { "rule": "equal", "type": "string" },
          "dates": { "rule": "within", "type": "dateRange" },
          "maxAmount": { "rule": "max", "type": "money" },
          "refundable": { "rule": "equal", "type": "boolean" },
          "offerId": { "rule": "equal", "type": "string" },
          "agent": { "rule": "equal", "type": "string" }
        }
      }
    },
    "acceptedArbiters": ["did:ethr:development:0x03…"]
  }
}
```

| Param | Required | Meaning |
|---|---|---|
| `did` | yes | The agent's DID. |
| `credentialFormats` | yes | Formats of the credentials the agent presents. |
| `attestedSkills` | yes | The skills of the card for which the agent presents credentials. |
| `callerRequirements` | no | What the agent requires from its callers: `signedRequests` (boolean); `delegatedActions`, the actions it executes only under a delegation chain; `delegationFormats`; `maxDelegationDepth`, the longest chain it accepts, root included (a positive integer). |
| `actions` | no | The schema of each action: for each constraint field, the rule that narrows it and the type of its value, from the vocabulary of [section 8](#8-constraint-vocabulary). Every delegated action MUST have a schema. |
| `acceptedArbiters` | no | The DIDs of the arbiters the agent accepts for disputes about its delegated actions, without repetitions. A server that declares them accepts a chain only if the chain's last delegation names one of them, and the chain's root lists that arbiter too ([section 10](#10-delegation-chains)). |

The params are strict: an unknown key, a malformed action id (dotted lower-case names, e.g. `flight.book`), a malformed field name (camelCase), an unknown rule or type, or a rule applied to a type it does not accept make the card invalid. `required: true` means the agent refuses every request that does not activate the extension. An agent served without the trust layer declares the extension with `required: false` and does not sign its card.

### 4.2 Signature and binding

- The card is signed with a detached JWS: the payload is the JCS serialization of the card without its `signatures` member; the card carries `"signatures": [{ "protected": "<header>", "signature": "<signature>" }]`. A new signature replaces the previous ones.
- The DID document of the agent lists the URL of its card as a service of type `AgentCard`. The card is served at `/.well-known/agent-card.json` of the agent's base URL.

A verifier that starts from a DID (for example from a discovery index) MUST, in this order: resolve the DID; fetch the card from an `AgentCard` service of the document; check that the card declares the extension and names that DID; check a signature against a key the DID document currently lists for `assertionMethod`; validate the params; check that the document lists the URL the card was fetched from; and, when looking for a skill, check that the card lists it among its skills and its attested skills.

### 4.3 Discovery

A discovery index maps skills to DIDs only. It is built from the registry's `DIDAttributeChanged` events that publish `AgentCard` services, and it is untrusted: a client re-resolves every DID and verifies every card as above. An index MAY keep names and URLs for display, but a client MUST NOT use them for any decision.

## 5. Activation

The client activates the extension in every call with the A2A 0.3 header `X-A2A-Extensions: <URI>`. A server also accepts the A2A 1.0 name, `A2A-Extensions`, and returns the activated extensions under both names. A server whose extension is required refuses a call that does not activate it with a JSON-RPC error whose message starts with `SSI extension required`.

## 6. Messages

The messages of the extension travel in the `metadata` of A2A messages (the request's `params.metadata` and the answer's `metadata`), under the extension URI. Each one has a `type`.

| Type | From | Fields |
|---|---|---|
| `challenge` | client | `did` (the client's DID), `nonce` (fresh, random) |
| `challenge-response` | server | `did` (the server's DID), `presentation` (compact JWT of the VP), `nonce` (the server's nonce, issued to the client) |
| `task-request` | client | `request` (compact JWS, [6.2](#62-task-request-and-response)), `salt`, `delegations` (optional, compact JWTs, root first), `receipts` (optional, the client's receipts of the server's earlier responses) |
| `task-response` | server | `did`, `nonce` (the next nonce, issued to the client); for a request of a task: `receipt`, `response` (leaves) and `salt` |
| `close` | client | `did` (the client's DID), `taskId`, `receipts` |
| `subtree-root` | server | `did`, `leaf` (the server's `subtree-root` leaf) |
| `cosign-request` | client | `taskId`, `root`, `size`, `leaf` (the server's subtree-root leaf), `index`, `path` (its inclusion proof) |
| `cosignature` | server | `did`, `cosignature` (signed record) |
| `cosign-refusal` | server | `did`, `reason` |

Messages are parsed strictly: a message with a missing or mistyped field is not that message. A server MUST remove anything a client writes under the URI before the request reaches the agent; the server itself passes the verified request to the agent there ([6.5](#65-what-the-agent-receives)).

### 6.1 Challenge

1. The client sends `challenge` with its DID and a fresh nonce *n*.
2. The server answers, without running the agent, with a VP of its credentials signed by its DID over *n* (`nonce`) and addressed to the client's DID (`aud`), and a nonce *m* of its own, bound to the client's DID.
3. The client verifies the VP ([section 14.1](#141-client)) and keeps *m* for its first request.

Nonces are random (16 bytes), single use, bound to the DID they were issued to, and expire: one minute by default on both sides. The client refuses a challenge response that comes after its own nonce expired.

### 6.2 Task request and response

A task request is a JWS (`typ` `JWT`) signed by the client with a key listed for `authentication`, with these claims:

| Claim | Meaning |
|---|---|
| `kind` | `request` |
| `iss`, `aud` | the client's and the server's DIDs |
| `nonce` | the server's nonce |
| `jti` | the A2A `messageId` of the message that carries the request |
| `iat`, `exp` | validity, 120 s by default |
| `payloadHash` | SHA-256(salt ‖ JCS(parts)), base64url, where *parts* are the A2A message parts and *salt* the 16 bytes sent as `salt` |
| `taskId`, `seq`, `step` | for a request of a task: the task, the exchange number in the conversation (from 1) and the step (e.g. `quote`, `booking`); the request is then a leaf of the task log, and the A2A `contextId` MUST be the task id |
| `authorization` | with a delegation chain: the hash of its last delegation |

A request for a delegated action carries the action in a data part of the message: `{"action": "hotel.reserve", "constraints": {…}, …}`. The constraints are the request's parameters, checked like the constraints of a delegation; `maxAmount` is the most the request may spend.

The answer carries `task-response` with the next nonce. For a request of a task it also carries two leaves of the server: its `receipt` of the request, and its `response`, which commits to the payload of the answer (the parts of the message, or of the artifacts of the task, or of its status message when it has no artifact) with a fresh salt. A refused request is answered with a JSON-RPC error whose message is `ssi-trust: <reason>`, and brings no nonce: the client challenges the server again.

The client signs a receipt of each response it accepts and sends it with its next request in the conversation, or in `close`.

### 6.3 Closing a conversation

`close` carries the client's last receipts. The server verifies them, records them, and answers with `subtree-root`: the root and size of its copy of the conversation, as a signed leaf. The client compares it with its own copy ([section 11](#11-the-task-log)).

### 6.4 Co-signing

See [section 12](#12-co-signing-and-anchoring).

### 6.5 What the agent receives

Once a request is verified, the server passes it to the agent under the URI as `{"type": "verified-request", "caller", "nonce"}`, with, for a request of a task, `taskId`, `seq` and `step`, and for a delegated action, `action`, `constraints`, `principal`, `delegations` (the hashes of the chain, root first), `reservation` (`{id, amount}`) and, when the server declares `acceptedArbiters`, `arbiter` (the DID of the arbiter the chain names). This entry is written by the server only.

## 7. Credentials

Every credential is a VC 1.1 JWT signed by its issuer. Any of them MAY carry a revocation entry:

```json
"credentialStatus": {
  "id": "eip155:31337:0x<StatusList>/0x<issuer identity>/3",
  "type": "EthereumStatusListEntry",
  "statusPurpose": "revocation",
  "statusListIndex": "3",
  "statusListContract": "eip155:31337:0x<StatusList>"
}
```

`StatusList.sol` keeps one bitstring per ERC-1056 identity; only the current owner of the identity in the registry (`identityOwner`) can set its bits, so the list survives a key rotation. A verifier MUST derive the identity from the issuer's DID, never from the entry, and MUST refuse a credential with a status entry it cannot read.

### 7.1 SkillCredential

```json
"type": ["VerifiableCredential", "SkillCredential"],
"credentialSubject": { "id": "<agent DID>", "skill": "hotel-booking" }
```

### 7.2 EndorsementCredential

```json
"type": ["VerifiableCredential", "EndorsementCredential"],
"credentialSubject": { "id": "<endorsed issuer DID>", "scope": ["hotel-booking"], "weight": 0.9 }
```

The issuer is the endorser. `scope` is a non-empty list of skills; `weight` is in (0, 1]. An issuer cannot endorse itself. The endorsed issuer publishes the endorsements it received as `{"issuer": "<DID>", "endorsements": ["<JWT>", …]}` at the URL of an `EndorsementList` service of its DID document.

### 7.3 DelegationCredential

```json
"type": ["VerifiableCredential", "DelegationCredential"],
"credentialSubject": {
  "id": "<delegate DID>",
  "onBehalfOf": "<principal DID>",
  "actions": ["hotel.reserve"],
  "constraints": { "city": "London", "maxAmount": { "amount": 450, "currency": "EUR" } },
  "parent": "<hash of the parent delegation's JWT>",
  "taskId": "<task id>",
  "terms": { "arbiter": "<arbiter DID>" }
}
```

The issuer is the delegator. The root of a chain has no `parent` and is signed by the principal (`issuer` = `onBehalfOf`). Every delegation MUST expire (`exp`); one hour by default, never later than its parent. `taskId` binds the delegation to one task ([section 10](#10-delegation-chains)).

`terms` (optional) is a JSON object of what is not a limit. It is signed with the delegation, but the chain rules do not narrow it, and a verifier MUST NOT read it as constraints. This version defines two terms:

- `arbiters`, in a root: the arbiters the principal accepts for disputes, in its order of preference, each `{"did", "name", "cardUrl"}` (`cardUrl` optional);
- `arbiter`, in the delegation to an agent: the DID of the arbiter of that engagement, the first of the root's arbiters that the agent accepts.

Applications MAY add terms of their own. The reference example records the facts of each booking and its level of risk in the root (`risk`), and names the root that the principal's approval of a plan narrows (`narrows`).

### 7.4 RulingCredential

```json
"type": ["VerifiableCredential", "RulingCredential"],
"credentialSubject": {
  "id": "<agent DID>",
  "issuer": "<DID of the issuer of the agent's skill credential>",
  "skill": "hotel-booking",
  "task": "0x<task commitment>",
  "agentAtFault": true,
  "rule": "overcharge-v1",
  "evidence": { "leaves": ["0x…"], "receipts": ["…"], "anchorBlock": 21 }
}
```

The issuer is the arbiter. The subject holds:

- `task`: the commitment keccak256(taskId ‖ salt), with a random 32-byte salt that stays with the evidence. The task id itself is never published.
- `rule`: the deterministic rule the arbiter applied.
- `evidence`: by hash, the leaves and receipts the ruling rests on, and the block of the task's anchor at which the arbiter checked the signers' keys.

Nothing about the claimant is in the credential. A ruling counts only through its record in the `RulingRegistry` ([section 13](#13-evidence-and-disputes)).

## 8. Constraint vocabulary

A delegation carries only values. The rule of each field comes from the verifier's own schema (its card's `actions`), never from the delegation, so a delegator cannot relabel a field to weaken it.

| Rule | A child narrows its parent when | Value types |
|---|---|---|
| `subset` | every element is in the parent | `string[]` |
| `equal` | it is the same value | `string`, `number`, `date`, `boolean` |
| `within` | the range lies inside the parent's | `dateRange` |
| `max` | it is not above the parent | `number`, `money`, `date` |
| `min` | it is not below the parent | `number`, `money`, `date` |

| Type | Value |
|---|---|
| `string` | a non-empty string |
| `string[]` | an array of non-empty strings |
| `number` | a finite number |
| `date` | `YYYY-MM-DD`, a real calendar day |
| `dateRange` | `{"from": date, "to": date}`, from ≤ to, both days included |
| `money` | `{"amount": number ≥ 0, "currency": "EUR"}`, an ISO 4217 code; amounts compare only in the same currency |
| `boolean` | `true` or `false` |

Values are strict: an object with any other key is not a value of its type, so `{"rule": "min", "value": 0.3}` in place of a number is a type error.

A child narrows its parent when it carries every field of the parent, each narrowed by its rule. It MAY add fields of its own, provided the verifier's schema declares them. A field the schema does not declare MUST be refused, in the child or in any ancestor: a constraint the verifier does not understand cannot be enforced. The constraints of a delegation apply to every action it lists, so a mandate for several actions uses fields that the schemas of all of them declare.

**No trust in constraints.** The bar an agent must clear is not a constraint. It follows from the action's level of risk ([section 9](#9-web-of-trust)), which the principal's mandate records in its signed terms. A constraint can therefore only restrict what is done (who, where, when, for how much, which offer, which agent), never how much trust it needs.

## 9. Web of Trust

Each verifier has its own policy: its anchors (issuers it trusts directly, each for some skills), the maximum number of hops (3 by default), where it finds endorsements, and caps on the walk.

**Edges.** For a skill, the verifier walks backwards from the issuer it scores: it reads the endorsements the issuer published (or an index of endorsements; both are untrusted), verifies each signature, and keeps one edge per (endorser, endorsed issuer, skill): the endorsement whose subject is that issuer, whose scope covers the skill, and which is the most recent (by issuance date) among those correctly signed by that endorser. If that endorsement is not yet valid, expired or revoked, the edge is absent: an older endorsement from the same endorser does not come back, and never counts as a second, independent path.

**Supersession is per skill.** A newer endorsement supersedes older ones of the same endorser only for the skills it covers. To withdraw a skill from an endorsed issuer, the endorser revokes the older endorsement that covers it.

**Caps.** The walk reads at most 50 endorsements per issuer and visits at most 200 issuers by default; a published list is fetched with a timeout (3 s), a size limit (256 KiB) and no redirects. What lies beyond a cap is ignored, and the result says that the walk was truncated. A cap can only lower a score.

**Score.** An anchor scores 1 for its skills. Otherwise:

1. take the best path from any anchor of the skill to the issuer, at most `maxHops` edges, where a path is worth the product of its weights (ties: fewer hops, then the lexical order of the DIDs); anchors only start paths;
2. remove its intermediate issuers and its edges;
3. repeat until no path is left;
4. combine the paths as 1 − Π(1 − p).

So the paths through the same issuer count once. The score is rounded to 6 decimals and returned with the paths used.

**Rulings.** The agent's score is the issuer's score times Π(1 − 0.5·t), over the records of the `RulingRegistry` ([section 13](#13-evidence-and-disputes)) against the agent for the skill that:

- found the agent at fault;
- are not revoked;
- are at most 365 days old, the validity of a skill credential.

t ∈ [0, 1] is the verifier's trust in the record's arbiter. The arbiter lists its arbitration credentials at the `CredentialList` service of its DID document ([section 13](#13-evidence-and-disputes)). t is the highest score, for the skill `arbitration`, that the verifier's own Web of Trust gives to the issuer of one of them. t is 0 when no listed credential verifies or has a trust path, and the ruling then changes nothing. The positive score comes first, then the rulings, once. Rulings never lower an issuer's score, nor the scores of its other agents: an issuer answers for its agents through its endorsers, who can read the registry and withdraw their endorsements. A verifier reads the records again at each decision.

**Levels of risk and bars.** The agent's score must reach the bar of the action. A quote, which spends nothing, has the bar 0.5. A booking has a level of risk, which a fixed rule computes from its facts:

| Fact | Points |
|---|---|
| its amount, the most it may cost, in euros: up to €100 | 0 |
| up to €500 | 1 |
| above €500 | 2 |
| it may be non-refundable | +1 |
| a context factor: last-minute, or for another person | +1 |

0 points is low risk, 1 medium and 2 or more high, with the bars 0.6, 0.7 and 0.8. Each bar is 0.85ʰ rounded down to one decimal: h is how many strong endorsements (weight 0.85) may stand between an anchor and the agent's issuer, 4 for a quote, then 3, 2 and 1 for a low, medium and high booking.

- When one agent takes several bookings of a task, each is assessed on the sum of their amounts.
- The principal MAY raise a level. It MAY lower a level only after an explicit warning, and a lowering holds only for the level it was confirmed for.
- The reference implementation records the facts, the points, the levels and the principal's change in the signed terms of the root of each booking (`risk`). The delegate and the principal's wallet thus compute the same level.

A fixed list of trusted issuers is the policy with anchors and no endorsements.

## 10. Delegation chains

A server that executes a delegated action MUST, before the agent runs, verify the chain sent with the request, root first, against its own schemas, in this order:

1. the chain is present and not longer than its `maxDelegationDepth`;
2. every link is a delegation signed with its issuer's current key, valid now (a clock skew of 30 s is tolerated for the start of validity);
3. the root has no parent and is signed by the principal (`issuer` = `onBehalfOf`); every other link names the hash of the link before it as `parent`, is signed by the delegate of that link, and acts for the same principal;
4. the last delegation is addressed to the server, the request is signed by its issuer (the caller authenticated by the nonce), and the request's `authorization` is its hash;
5. the last delegation names a task, and every link that names one is used in that task: the request's `taskId` and its A2A `contextId` are that task;
6. the server executes the action; every link's constraints are declared by the server's schema and well typed; every link narrows the one before it: actions among the parent's, an expiry no later, constraints narrowed by the rules;
7. the action is among those of the last delegation, and the request's constraints narrow that delegation's;
8. if the server declares `acceptedArbiters`: the last delegation names an arbiter (`terms.arbiter`), the root lists it (`terms.arbiters`), and the server accepts it;
9. no link is revoked.

**Spending.** Spending is cumulative. The server records what it spent under each delegation, keyed by the delegation's hash. A request's amount (its `maxAmount`) is reserved under the budget (`maxAmount`) of every link that has one, in the same atomic step as the check, if it fits in each with what was already spent or reserved; otherwise the request is refused. The reservation is confirmed when the task completes and released when it fails, so two concurrent requests cannot both pass. A reservation left open by a crash keeps counting: the server cannot know whether the action took place.

**Siblings.** A server sees only its own chain, so it cannot check what the delegator gave to others. Before issuing delegations under the same parent, the delegator MUST check that each one narrows the parent under the schema of its delegate and that their budgets add up to at most the parent's. Because each server also reserves under the root's budget, no single server spends more than the principal's maximum.

**Roots that narrow a root.** A principal MAY sign a root that narrows another of its roots, for example to approve one booking of a plan. The reference example's approval (D0′):

- carries the root's constraints narrowed to one offer, and pins the offer (`offerId`) and the agent (`agent`);
- names the root it narrows (`terms.narrows`);
- shares the root's expiry and its status entry, so revoking the mandate revokes it;
- is booked once: the agent keys the booking by the approval's hash.

A server verifies it as any root. The delegate checks that it narrows the root it names, under the schema of the agent.

## 11. The task log

**Leaves.** Every message of a task is a signed record (a JWS, `typ` `JWT`). Its claims always carry `kind`, `iss`, `taskId`, `seq`, `step` and `iat`:

| Kind | Signed by | Other claims |
|---|---|---|
| `request` | the client | [section 6.2](#62-task-request-and-response) |
| `response` | the server | `aud`, `payloadHash`, `inReplyTo` (the leaf hash of the request) |
| `receipt` | the receiver of a request or a response | `aud` (its sender), `of` (its leaf hash) |
| `entry` | its signer, for itself (e.g. a trust decision, a delegation issued) | `payloadHash` |
| `subtree-root` | the server | `aud` (the client), `root`, `size` |

The log also keeps two signed records that are not leaves: `cosignature` (`taskId`, `root`, `size`) and `anchor-record` ([section 12](#12-co-signing-and-anchoring)).

**Salted hashes.** A leaf commits to its payload with SHA-256(salt ‖ JCS(payload)) and a fresh 16-byte salt that travels with the payload. A leaf can be shown without its payload, and revealing one payload reveals nothing about the others.

**Trees.** Trees follow RFC 9162: the leaf hash is SHA-256(0x00 ‖ JWS), an internal node is SHA-256(0x01 ‖ left ‖ right), a tree of n leaves splits at the largest power of two smaller than n, and the empty tree hashes to SHA-256 of nothing. Leaves are ordered by `seq`, then by leaf hash, so that both parties compute the same tree whatever order the messages arrived in.

- The **conversation** of a client and a server in a task is the set of their requests, responses and receipts. A refused request is in neither copy.
- The server signs the root of its copy in a `subtree-root` leaf; the client accepts it only if it equals the root of its own copy.
- The **task tree** of the client holds its own entries and, for each server, the last subtree-root leaf that server signed for it.
- A **nested proof** leads from any message to the task root: an inclusion proof from the message to the conversation root stated by the subtree-root leaf, then one from that leaf to the task root.

## 12. Co-signing and anchoring

1. When every conversation is closed, the client computes the task root and sends each server a `cosign-request`: the root, the size, the server's subtree-root leaf and its inclusion proof.
2. A server co-signs only if the leaf is a subtree root it signed and the proof leads to the root; it answers with a `cosignature` record of (task, root, size), or a `cosign-refusal`.
3. There is a deadline, 5 s by default: whoever has not answered is recorded as missing, and nobody can veto the anchor.
4. The client anchors the root with `TaskAnchor.anchor(taskId, root, identity)`, on behalf of its ERC-1056 identity, signed by the identity's current owner.
5. The client signs an `anchor-record`: the root, the size, the co-signatures, the missing servers, the refusals with their reasons, and the anchor (`chainId`, `contract`, `txHash`, `blockNumber`, `identity`).

`TaskAnchor.sol` keeps one anchor per (identity, task): a root is written once, the zero root is refused, and `getAnchor(identity, taskId)` returns the root, the block and its time. Keying by identity means that a participant who learns the task id cannot take the coordinator's place by anchoring first. A verifier reads the anchor of the identity it expects.

## 13. Evidence and disputes

An evidence bundle proves one signed message of a task:

```json
{
  "type": "evidence",
  "taskId": "0x…",
  "anchoredBy": "<coordinator DID>",
  "leaf": "<the disputed message, a signed leaf>",
  "payload": "<what it commits to>",
  "salt": "<its salt>",
  "signerDocument": { "…": "the signer's DID document at the anchor's block" },
  "proof": { "inner": { "index": 3, "size": 8, "path": ["0x…"] }, "subtreeRoot": "<JWS>", "outer": { "index": 9, "size": 15, "path": ["0x…"] } },
  "cosignature": "<the signer's co-signature of the task root>"
}
```

The verifier (an arbiter) trusts none of it blindly. In this order it:

1. checks the shape (no other field);
2. reads the anchor of `anchoredBy` for the task from the chain;
3. resolves the signer's DID as of the anchor's block and compares it with the bundle's document;
4. checks the leaf's signature with that document, and its payload and salt;
5. checks the subtree root, signed by a party of the conversation;
6. checks that the nested proof leads to the anchored root;
7. checks the signer's co-signature of that root.

The bundle reveals one payload; the rest of the task appears only as hashes. Checking the keys as of the anchor's block shows that the key was valid when the root was anchored, after the message was signed, even if the signer has rotated its key since.

**Jurisdiction.** An arbiter rules only on a task whose chain names it. The request's delegations, bound to the request by hash, lead to a root that the claimant signed and that lists the arbiter.

**Rulings.** The arbiter decides under a deterministic rule, which it names in the ruling. Under the reference rule, `overcharge-v1`, the agent is at fault if it charged more than the lower of two prices:

- the approved price: the request's, signed by the coordinator under the principal's mandate, or the principal's own when the chain's root is the principal's approval of the booking ([section 10](#10-delegation-chains));
- the price in the agent's own signed confirmation.

Amounts in different currencies are not compared, and the rule then does not decide.

The arbiter issues a `RulingCredential` ([7.4](#74-rulingcredential)) to the parties and publishes its record:

`RulingRegistry.publish(arbiter, agent, issuer, skill, task, rulingHash, agentAtFault)`

- `arbiter`, `agent` and `issuer` are the ERC-1056 identities of the arbiter, of the agent and of the issuer of the agent's skill credential.
- `skill` is keccak256 of the skill's name, and `task` the task commitment.
- `rulingHash` is keccak256 of the credential's JWT.

The transaction must come from the arbiter identity's current owner. A record is written once, and only that owner can revoke it (`revoke(rulingHash)`). `rulingsByAgent(agent, skill)` and `rulingsByIssuer(issuer, skill)` list the records. Verifiers read them from contract state, never from event logs, which nodes may drop. The contract does not judge arbiters: any identity can publish rulings as itself, and each verifier weighs them by its own trust in the arbiter ([section 9](#9-web-of-trust)).

**The arbiter's credential.** An arbiter holds a `SkillCredential` for the skill `arbitration`. Its DID document has a service of type `CredentialList`, added through an ERC-1056 attribute, whose endpoint serves `{"holder": "<DID>", "credentials": ["<JWT>", …]}`. A verifier thus finds the credential from the arbiter's address in a record.

## 14. Checks and errors

### 14.1 Client

The client MUST verify the card ([4.2](#42-signature-and-binding)) and then the VP of the challenge response: its signature, the client's nonce and audience, every embedded credential (signature, validity, status bit), a skill credential for the requested skill whose subject is the holder, and trust: the agent's score, its issuer's score after the rulings against the agent, reaches the bar of the action's level of risk ([section 9](#9-web-of-trust)). The credentials are read from the signed JWT, never from an outer JSON copy, and an invalid or revoked credential is refused before its issuer is scored. For a request of a task, the client MUST verify the server's response and receipt (signed by the server, addressed to the client, same task, exchange and step, naming the request, and committing to the content received) before recording them.

### 14.2 Server

The server MUST verify every task request before the agent runs:

1. the signature, with a key listed for `authentication` in the caller's current DID document;
2. that it is a request, addressed to the server and not expired (with a clock skew of 30 s);
3. that it covers the message that carried it (`jti`) and its parts (salted hash);
4. for a request of a task, its exchange and step, and that it arrived in the task's context;
5. that its nonce was issued to the caller, unused and not expired;
6. the receipts it carries;
7. the delegation chain, if the action is delegated ([section 10](#10-delegation-chains)), reserving its amount.

### 14.3 Reasons

Every check returns `ok`, a stable `reason` and its duration. The reasons, which a refusal carries in its JSON-RPC error (`ssi-trust: <reason>`):

| Area | Reasons |
|---|---|
| Signatures | `valid signature`, `malformed signature`, `invalid signature`, `signer mismatch`, `key not in DID document` |
| Agent Card | `Agent Card verified`, `Agent Card unavailable`, `unsigned Agent Card`, `invalid Agent Card signature`, `Agent Card key not in DID document`, `Agent Card not bound to DID`, `skill not in Agent Card`, `invalid extension params`, `DID resolution failed` |
| Presentation and credentials | `accepted`, `invalid presentation signature`, `challenge mismatch`, `audience mismatch`, `invalid presentation`, `no credential in presentation`, `invalid credential signature`, `credential does not match its proof`, `expired credential`, `invalid credential`, `subject mismatch`, `skill mismatch`, `untrusted issuer`, `revoked credential`, `status check unavailable`, `invalid challenge response`, `holder mismatch` |
| Trust | `no trust path`, `trust score below threshold` |
| Requests | `request verified`, `missing signed request`, `invalid request signature`, `request audience mismatch`, `expired request`, `request content mismatch`, `request task mismatch`, `unknown nonce`, `nonce already used`, `expired nonce`, `SSI extension required` |
| Delegations | `delegation chain verified`, `missing delegation`, `delegation chain too long`, `invalid delegation`, `invalid delegation signature`, `delegation not yet valid`, `expired delegation`, `revoked delegation`, `delegation root not signed by the principal`, `broken delegation chain`, `delegation not addressed to this agent`, `request not signed by the last delegator`, `request not bound to its delegation`, `delegation not bound to a task`, `delegation bound to another task`, `unknown action`, `action not delegated`, `missing action`, `invalid constraints`, `delegation widens its parent`, `request outside its delegation`, `delegated budget exceeded`, `currency mismatch`, `arbiter not accepted` |
| Log | `response verified`, `missing signed response`, `invalid signed response`, `response content mismatch`, `invalid receipt`, `invalid log record`, `logs match`, `logs differ`, `invalid inclusion proof` |
| Co-signing | `root co-signed`, `co-signature refused`, `no co-signature before the deadline`, `invalid co-signature` |
| Evidence | `evidence verified`, `invalid evidence`, `task not anchored` |

## 15. Security considerations and limitations

- **Keys.** The reference example derives every key from Hardhat's public development mnemonic. Anybody can derive them: they are for a local chain only.
- **Current keys.** Live checks use the current DID document: a signature made with a key the DID no longer lists does not verify. Evidence uses the document as of the anchor's block instead ([section 13](#13-evidence-and-disputes)).
- **Untrusted inputs.** Discovery indexes, endorsement lists and endorsement indexes are untrusted: every DID is re-resolved and every endorsement verified. A list that is unavailable, too large or slow only lowers scores.
- **Sibling budgets** are checked by the delegator, not by the servers ([section 10](#10-delegation-chains)). A server holds the principal's maximum as a bound.
- **Streams.** In `message/stream`, the server verifies the request and returns the next nonce and its receipt, but signs no response leaf: a logged exchange uses `message/send`.
- **Close and co-sign messages** need no nonce: the receipts they carry are signed, and a server co-signs only a root that holds its own signed subtree root.
- **Denial of anchoring.** Before the anchor, a coordinator can still refuse to anchor; the servers keep their own signed copies of their conversations and their co-signatures.
- **Language models** never hold keys, credentials, nonces or delegations. A model may extract facts from the principal's words and choose among what the code allows. Its choices are arguments to code, and every check is code. Nothing that can loosen security comes from natural language: a lower level, a higher cap or another arbiter.
- **A root that pins no agent.** A root for one part of a task, such as a hotel booking with its cap, names no agent. A delegate could engage several agents under it. Each one reserves under the root's budget in its own ledger, and none can see what the others reserved.
  - The delegate's code prevents this: the reference assistant makes one plan per task, with one offer per part, and carries it out once.
  - The log proves it afterwards: every delegation the delegate issues is a leaf of the anchored task log, so the log shows which agents were engaged under each root.
  - A principal who wants the agents themselves to enforce a single booking signs a root that pins it ([section 10](#10-delegation-chains)): its offer, its agent and its price, booked once.
- **Rulings are public.** A record names the agent, its issuer and the skill, with a salted commitment to the task: nothing about the principal or the coordinator. The ruling credential and the evidence stay with the parties.
- **Future work.** This version has no anomaly rule, which would raise the level of a booking from the history of the task, for example a sudden change of agent or price.

## 16. A2A 1.0

The reference implementation uses A2A 0.3 (the A2A JavaScript SDK 0.3 and ADK 2.5). With A2A 1.0:

- the extension is activated with the header `A2A-Extensions` instead of `X-A2A-Extensions`; servers of this version already accept both and answer with both;
- the messages of this extension travel in the `metadata` of A2A messages, under the extension URI, as before: they do not depend on the transport binding or on the names of the methods;
- the card signature ([4.2](#42-signature-and-binding)) is a detached JWS over the JCS serialization of the card without its signatures, the form of the `signatures` member of the Agent Card;
- the version of the extension does not change: the URI stays `/v1`.

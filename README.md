# Trust-Aware Agentic AI: Integrating A2A with Self-Sovereign Identity and Web of Trust

## At a glance

The architecture adds four layers to A2A:

| Layer | The question it answers | How |
|---|---|---|
| **Authentication** (SSI) | Who is this agent, and who certified what about it? | DIDs, signed Agent Cards and Verifiable Credentials |
| **Trust in issuers** (Web of Trust) | Is whoever certified it trusted enough for this action? | Scores that each verifier computes from its own trust anchors |
| **Authorization** (delegations) | For whom does it act, and within which limits? | Chains of delegation credentials, each link narrower than the one before it |
| **Audit** (the signed, anchored log) | What did each agent say, and can anyone check it? | Signed messages under one co-signed Merkle root per task, anchored on-chain |

- Every agent and every issuer has a DID registered on a blockchain, which acts as the Verifiable Data Registry (VDR).
- Agents are discovered by skill through an off-chain search index. The index is untrusted, so every result is re-verified on-chain.
- Agents prove claims about themselves (affiliation, certifications, authorizations) with Verifiable Credentials. They present them as a Verifiable Presentation signed over a nonce chosen by the client.
- A cryptographically valid credential is not enough. Each verifier decides whether to trust the issuer through a Web of Trust built from its own trust anchors and issuer endorsements. This is the core research contribution.
- Verification goes both ways. The caller verifies the callee's capabilities, and the callee verifies the caller's delegation chain back to the user.
- Every exchange is signed and acknowledged. Logs stay off-chain with each agent. Only a co-signed Merkle root per task is anchored on-chain.
- A rule, not a language model, decides how risky each booking is and how much trust it needs. The user approves a plan before any high-risk booking is made.
- Anyone can audit a booking afterwards. A verifier checks its evidence against the chain and reports what holds and what does not. It does not judge, and it publishes nothing.

## Repository

The main library is written in TypeScript. It is the npm package `trust-aware-agentic-ai` defined by the root [`package.json`](package.json). It is built on Veramo, with `did:ethr` identities on a local Hardhat chain, credentials as JWTs and on-chain revocation lists. Its second entry point, `trust-aware-agentic-ai/adk`, serves and calls agents built with Google's ADK over A2A 0.3.

| Path | Content |
|---|---|
| [`src/`](src/) | The library: DIDs, Verifiable Credentials and Presentations, revocation, verification, signed Agent Cards, discovery, the Web of Trust, the levels of risk and their bars, delegation chains, the signed task log, co-signing, anchoring, and the evidence for an audit; [`src/adk/`](src/adk/) serves and calls ADK agents over A2A with the extension |
| [`contracts/`](contracts/) | `StatusList.sol`, the on-chain revocation lists; `TaskAnchor.sol`, the anchors of task roots |
| [`scripts/`](scripts/) | `verify-evidence.ts`, the auditor's command |
| [`tests/`](tests/) | Unit tests of the library |
| [`spec/ssi-trust/v1/`](spec/ssi-trust/v1/SPEC.md) | The specification of the A2A extension |
| [`examples/trip_planner/`](examples/trip_planner/) | The complete example: Alice's trip, booked by A2A agents that verify each other, with delegations, a signed and anchored log, its audit, attacks and an evaluation |

### Quick start

With Node.js 26 (see [`.nvmrc`](.nvmrc)), install the library and run its unit tests:

```bash
npm install
npm test
```

Then run the complete example. It runs offline, with a rule-based stand-in for the language model:

```bash
cd examples/trip_planner
npm install
npm run trip:chain              # in a terminal of its own: the local chain
npm run trip:setup              # identities, credentials, endorsements
npm run trip:run -- --yes       # Alice's trip, with the trust layer
npm run trip:audit              # a third party verifies the evidence of the hotel booking
```

[Its README](examples/trip_planner/README.md) describes the scenario and the other commands: the baseline without the trust layer, the attacks and the evaluation report.

---

## Goal

In an open ecosystem, agents from different organizations must discover each other, delegate tasks and collaborate without knowing each other in advance. A2A standardizes how agents communicate, but an Agent Card is a self-declaration: it does not prove that the agent's claims are true. This architecture adds a trust layer based on SSI (DIDs and VCs) and a decentralized trust model (Web of Trust), with no shared central trust authority. It also adds tamper-evident auditing of multi-agent tasks.

## Building blocks

| Component | Role in the architecture |
|---|---|
| **A2A protocol** | Agent-to-agent communication and task lifecycle. Agents describe themselves with an Agent Card, which A2A 1.0 allows to be signed with JWS. |
| **DID / DID document** | Decentralized identifier of each agent and issuer. It resolves to the public keys and a service endpoint pointing to the Agent Card. |
| **Verifiable Credential (VC)** | Signed claim by an issuer about an agent, e.g. "belongs to org X", "certified for Y", "authorized to do Z". |
| **Verifiable Presentation (VP)** | Package of VCs presented by the agent and signed with its own key, which proves possession. |
| **Delegation credential** | Signed by a delegator for a delegate's DID, on behalf of a user. Each link of a chain narrows the actions and constraints of the link before it. |
| **Blockchain (VDR)** | Public, tamper-evident registry of DIDs, issuer keys and revocation status. It also stores the anchored task roots. |
| **Web of Trust (WoT)** | Per-verifier model that decides whether to trust an issuer it does not directly know, using endorsements and trust propagation. |
| **Merkle anchoring** | Off-chain signed logs, with only the Merkle root written on-chain per task. |
| **Evidence bundle** | One signed answer of an agent, with its proof to the anchored root and the delegations behind it. Anyone can verify it against the chain. |

## Roles

| Role | Who | Responsibilities |
|---|---|---|
| **User** | Human or organization | States the goal, signs the root delegation credentials (one per part of the task) for the coordinator, and approves the plan when a booking is high risk |
| **Coordinator** | A2A client agent | Discovers agents, verifies them, evaluates trust, delegates, composes the final audit root and anchors it |
| **Agent** | A2A server agent | Owns its DID and holds its VCs. Signs its Agent Card and messages, presents VPs, keeps its own log segment. It becomes a client itself when it sub-delegates. |
| **Issuer** | Agent operator, organization, certification body, auditor | Issues VCs about agents and may endorse other issuers |
| **Trust anchors** | Issuers that a given verifier trusts directly | Starting points for Web of Trust evaluation, set by local policy |
| **Search index** | Off-chain service, rebuildable from the chain | Capability search over registered agents |
| **Auditor** | Anyone | Verifies the evidence of a booking against the chain, with no key and no account. Reports what holds; judges nobody and publishes nothing |

Every agent plays several SSI roles: holder of its own credentials, verifier of the agents it calls, and potentially issuer of task-completion attestations.

## What lives where

| Data | Location | Rationale |
|---|---|---|
| Agent DIDs and DID documents (keys, Agent Card endpoint) | On-chain | Public, tamper-evident resolution. The full history supports key rotation. |
| Issuer DIDs | On-chain | Verifiers must resolve issuer keys to check VC signatures |
| Revocation / status lists | On-chain | Status can be checked without contacting the issuer |
| Issuer endorsements (WoT edges) | Off-chain, as VCs listed by the endorsed issuer at a service of its DID document; their revocation status on-chain | Input to trust evaluation, checked by each verifier itself |
| Delegation credentials | Off-chain, sent with every request they authorize; their revocation status on-chain | The callee verifies the whole chain before acting |
| Agent Cards | Off-chain at the agent's endpoint, signed with the agent's DID key | Large and frequently updated |
| VCs | Off-chain, held by the agent | No need to publish them |
| Skill search index | Off-chain, untrusted | Blockchains are poor at queries |
| Task logs | Off-chain, each agent stores its own segment | Cost, latency, privacy, GDPR |
| Task Merkle roots | On-chain | Trusted timestamp, ordering, tamper evidence |
| Evidence bundles | Off-chain, with whoever is given one | They reveal one answer and what authorized it; the rest of the task appears only as hashes |

Agent DIDs are public by design. Human holders should avoid public DIDs because they make users correlatable across verifiers. Agents, like issuers, *want* to be discoverable, so this privacy concern does not apply to them.

## End-to-end flow

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant C as Coordinator (A2A client)
    participant I as Search index (off-chain)
    participant L as Blockchain (VDR)
    participant A as Agent A
    participant B as Agent B

    U->>C: Goal + delegation credential
    C->>I: Query by required skills
    I-->>C: Candidate agent DIDs
    C->>L: Resolve agent DIDs
    L-->>C: DID documents (keys, Agent Card endpoint)
    C->>A: Fetch signed Agent Card, send nonce
    A-->>C: Agent Card + VP signed over nonce
    C->>L: Resolve issuer DIDs, check revocation
    Note over C: Verify VCs, evaluate issuers via Web of Trust
    C->>U: Plan, when a booking is high risk
    U-->>C: Approval of each booking (D0′)
    C->>A: Signed task request + delegation chain
    Note over A: Verify caller and delegation chain
    A->>B: Sub-delegation (same protocol, narrower rights)
    B-->>A: Signed result + signed subtree root
    A-->>C: Signed result + signed subtree root
    Note over C,B: Participants co-sign the final task root
    C->>L: Anchor task Merkle root
    Note over C,L: Later, anyone can verify the evidence of an answer
    C-->>A: (optional) Task-completion credential
```

### Step 1: Registration

- Every agent and every issuer registers its own DID on-chain. Only the DID controller can create or update a DID document.
- The DID document lists the public keys and a service endpoint pointing to the Agent Card.
- Issuers publish revocation status lists on the registry, or commitments to them.

### Step 2: Discovery

- The coordinator derives the required skills from the user's goal.
- It queries an off-chain search index built from the on-chain registry and the Agent Cards it references.
- The index is untrusted. It can hide agents but cannot forge them, because the client re-verifies every result against the chain: resolve the DID, fetch the Agent Card, verify the card's signature with the DID key.
- Capability matching (semantic, possibly LLM-based) happens off-chain.
- Discovery is not trust. The registry says that an agent exists and which keys it controls. It does not say whether the agent should be trusted.

### Step 3: Authentication

- The client fetches the signed Agent Card and sends a fresh nonce.
- The agent replies with a VP that contains its VCs and is signed over the nonce with its DID key.
- This prevents replay. VCs are not secret, and an impostor serving copied VCs from its own endpoint cannot sign the nonce.
- With its VP, the agent sends a nonce of its own. The client signs its task request over that nonce, and every answer brings the nonce of the next request, so a request is accepted once, and only from the DID the nonce was issued to.
- The binding persists for the whole session. Every later message signature is verified against the same DID that the VCs were issued to.

### Step 4: Credential verification and trust evaluation

**Cryptographic verification**

- issuer signature on each VC, with the issuer DID resolved on-chain
- validity period
- revocation status
- credential subject equal to the agent's DID
- claims that actually cover the required skill or authorization

**Trust evaluation**

- Each verifier has its own trust anchors, the issuers it trusts directly.
- Unknown issuers are evaluated through endorsements, which are credentials in which one issuer vouches for another.
- A path from an anchor is worth the product of the endorsement weights along it, and is at most three hops long. Independent paths, which share no intermediate issuer, combine as 1 − Π(1 − p): two weak paths are worth more than either alone.
- The agent's score is the score, for the skill, of the issuer of its credential.
- The score must reach the bar of the action's level of risk. A rule computes the level from the facts of the booking:
  - the cap: 0 points up to €100, 1 up to €500, 2 above;
  - +1 if the booking may be non-refundable;
  - +1 for a context factor (last-minute, or for another person).

  0 points is low risk, 1 medium, 2 or more high. When one agent takes several bookings, each is assessed on the sum of their caps.
- The bars are 0.5 for a quote, 0.6 for a low booking, 0.7 for medium and 0.8 for high. Each is 0.85ʰ rounded down: h is how many strong endorsements (weight 0.85) may stand between an anchor and the agent's issuer (4, 3, 2 and 1).
- The user may raise a level freely, and lower it only after an explicit warning. Both changes are signed with the mandate.
- A cryptographically valid VC from an untrusted issuer is rejected.

### Step 5: Authorization of the caller

- The called agent verifies who the caller is and on whose behalf it acts. This addresses the risk of agents operating with delegated human or service credentials.
- Delegation is a chain of credentials: User → Coordinator → Agent A → Agent B.
- Each link is signed by the delegator and names the delegatee's DID. A link can only narrow rights (allowed actions, resources, expiry, budget), never widen them. This is attenuation, as in UCAN-style capability chains.
- Each agent publishes, in its signed Agent Card, the rule that narrows each constraint of its actions (`subset`, `equal`, `within`, `max`, `min`). Delegations carry only values, so a delegator cannot relabel a rule to widen it.
- The callee verifies the entire chain back to the user before executing.
- When a booking is high risk, or its agent qualifies only because the user lowered its level, the coordinator asks the user to approve the plan. Her wallet computes the levels itself and shows the plan from a fixed template. It then signs one approval (D0′) per booking: a root that narrows the root of the part to that offer, that agent and that price. The agent books once per approval.
- Budgets are cumulative. Before acting, the callee reserves the amount under every budget of the chain, so two concurrent requests cannot both spend the same money.

### Step 6: Recursive delegation

- Every agent that sub-delegates becomes a client and repeats Steps 2–5 for its own sub-agents.
- Verification results can be cached per session so they are not repeated for every request.

### Step 7: Signed exchanges and audit anchoring

- Every request is signed by its sender and every response by its responder. The counterparty returns a signed receipt, so no party can later omit a step.
- Each agent keeps its own log segment locally.
- When a conversation ends, the agent returns the signed root of its subtree, which covers its own exchanges and the roots of its sub-delegations. The caller checks it against its own copy.
- The coordinator composes the final task root. All participants co-sign it before a deadline: a missing or refusing signer is recorded, but cannot block the anchor. Only that root is anchored on-chain.
- Before it co-signs, each agent checks the proof that its own entries are in the tree. It refuses a root that leaves out any message of its conversation.
- Anchoring is triggered by any terminal state (completed, failed, canceled, rejected). Long-running tasks, e.g. those waiting for human input, also get timeout-based checkpoints.

### Step 8: Audit

- Anyone can check what an agent answered in a task, without trusting the coordinator, the agent or whoever hands over the evidence.
- The coordinator builds an evidence bundle from its log:
  - the agent's signed answer with its payload, and the request it answers;
  - the agent's DID document as it was at the anchor's block;
  - the inclusion proof to the anchored root, and the agent's co-signature of that root;
  - the delegations behind the request, and the agent's signed card with the rules they are checked under.
- The verifier reads the root from the chain. It checks every signature against the signer's DID document at the anchor's block, the inclusion proof, and the delegation chain from its root to the agent. For an approved booking, it also checks that the approval (D0′) narrows the root it names (D0).
- It reports every check, passed or failed. It does not judge who is right, and it publishes nothing.
- It is a function, `verifyEvidence`, and a command: `npm run -s verify-evidence -- <bundle.json> --rpc <url> --anchor <TaskAnchor address>`.

### Step 9: Feedback into the Web of Trust

- After anchoring, the coordinator may issue a task-completion credential to the agent, such as "agent X completed task Y correctly". It references the anchoring transaction.
- The agent can present this credential in future interactions, and verifiers can use it as evidence in trust evaluation.

## Audit log structure

**Leaf (one per logged event)**

Every leaf is a compact JWS signed by its sender. A task request, for example, carries these claims:

```json
{
  "kind": "request",
  "iss": "did:ethr:development:0x…coordinator",
  "aud": "did:ethr:development:0x…agentA",
  "taskId": "0x…",
  "seq": 2,
  "step": "booking",
  "payloadHash": "base64url(SHA-256(salt || JCS(payload)))",
  "authorization": "base64url(SHA-256(delegation credential used))",
  "nonce": "…",
  "jti": "…",
  "iat": 1796600000,
  "exp": 1796600120
}
```

The other kinds are `response` (it names the request it answers), `receipt` (it names the message received), `entry` (a record of the coordinator's own, such as a trust decision or a delegation it issued) and `subtree-root`. The leaf hash is SHA-256(0x00 ‖ JWS), and trees follow RFC 9162. Leaves are ordered by exchange number, then by hash, so both sides of a conversation compute the same tree.

**Nested trees that mirror the delegation chain**

```mermaid
flowchart TB
    R["Task root<br/>(co-signed, anchored on-chain)"]
    E1["mandate, trust decisions, delegations<br/>(entries signed by Coordinator)"]
    S1["subtree root of Coordinator ↔ A<br/>(signed by A, checked by Coordinator)"]
    S1a["request Coordinator → A<br/>(signed by Coordinator)"]
    S1b["receipt of the request<br/>(signed by A)"]
    S1c["response A → Coordinator<br/>(signed by A)"]
    S1d["receipt of the response<br/>(signed by Coordinator)"]
    S2["subtree root of A ↔ B"]

    R --- E1
    R --- S1
    S1 --- S1a
    S1 --- S1b
    S1 --- S1c
    S1 --- S1d
    S1 --- S2
```

**Properties**

- **Selective disclosure:** a single step can be revealed to an auditor with its inclusion proof, without revealing the rest of the task.
- **Privacy across hops:** A sees only the root of B's subtree, not the details of B's sub-delegations.
- **Salted payload hashes:** they prevent guessing low-entropy payloads from their hashes. Payloads stay with the agents that exchanged them; only their hashes go up the tree.
- **Accountability for permissions:** the `authorization` field records which delegation credential authorized each action.
- **Batching:** per-task roots can be aggregated into a periodic batch root, so only one transaction is needed per batch. Each task keeps an inclusion proof to the batch root.

## Key design decisions

- **The blockchain is a registry, not a trust authority.** It provides tamper-evident resolution of identifiers, keys and status without a single operator. Whether to trust an issuer is decided by each verifier through the Web of Trust.
- **Message-level signatures are required.** A signed Agent Card proves the card's integrity and who signed it, but it does not cover later task requests.
- **Only Merkle roots go on-chain.** Full logs on-chain would be costly and slow, would expose task content, and their immutability conflicts with the GDPR right to erasure.
- **What the chain adds beyond signatures.** Signatures already give non-repudiation. The chain adds trusted timestamps and ordering, and it prevents a log custodian from rewriting or deleting history, without a shared trusted third party. Within a single organization, a transparency log (e.g. Certificate Transparency, Sigstore Rekor) would be a sufficient baseline for comparison.
- **Receipts cover the pre-anchoring window.** Tampering with an in-progress log is detectable because the counterparty holds signed copies. Anchoring mainly protects against collusion and log loss.
- **`did:web` vs a ledger-based DID method.** `did:web` needs no blockchain but inherits trust from DNS and TLS certificate authorities, which are the central points this design aims to avoid.
- **Key rotation.** The chain preserves the full DID document history, so logs signed with old keys remain verifiable.
- **The model reads the context, the rule decides.**
  - A language model may extract facts from the user's words, such as the cap of each booking, and choose among the offers the code allows.
  - Deterministic code computes the levels, the bars, the scores and every security decision: identity, credentials, trust, delegations, approvals, signatures and budgets.
  - Nothing that can loosen security comes from natural language. A restriction may, after the user confirms it.
- **The audit proves, it does not judge.** It shows what an agent signed and under which authorization. What follows is up to the agent's issuer, which can revoke its credential, and to that issuer's endorsers.

## Threats and mitigations

| Threat | Mitigation |
|---|---|
| Forged or tampered Agent Card | Card signed with the agent's DID key (JWS), key resolved on-chain |
| Impostor replaying copied VCs | VP signed over a client-chosen nonce (proof of possession) |
| Valid VC from a rogue or unknown issuer | Web of Trust evaluation starting from the verifier's trust anchors |
| Ring of issuers vouching for each other (Sybil) | Paths start only from the verifier's own anchors, so the ring scores 0 |
| Compromised issuer endorsing a rogue one | A path is worth the product of its weights, so an endorsement is never worth more than its endorser; revoking one endorsement on-chain cuts every path through it |
| Revoked or expired credential | Status list check on the registry, validity period check |
| Malicious or censoring search index | Index treated as untrusted, every result re-verified on-chain, multiple indexes |
| Privilege escalation along the delegation chain | Attenuated delegation credentials, full-chain verification by the callee |
| Replayed task request | Single-use nonces of the callee, bound to the caller's DID |
| Prompt injection into the coordinator's model | The model only reads and proposes. The mandate, the caps, the levels and bars, the plan approval and the accepted agents are enforced by code. |
| Plan changed after the user approved it | Each approval pins the offer, the agent and the price of one booking; the agent books once per approval |
| Agent that does not keep what it confirmed | Its signed confirmation can be proven to anyone. No score changes by itself: see [Limitations](#limitations) |
| Log tampering or omission | Signed messages, counterparty receipts, co-signed anchored Merkle root. An agent co-signs only a root that holds its whole conversation |
| An agent denying what it signed | Evidence checked against the anchored root, with the signer's keys as they were at the anchor's block |
| Agent key compromise | Key rotation via DID document update, with history preserved on-chain |

`npm run trip:attacks` in [`examples/trip_planner`](examples/trip_planner/) runs seven of these attacks and shows each one blocked.

## Implementation status

The library implements the steps above as follows. [`spec/ssi-trust/v1/SPEC.md`](spec/ssi-trust/v1/SPEC.md) specifies the messages and the checks.

| Step | Where | What is implemented |
|---|---|---|
| 1. Registration | [`identity.ts`](src/identity.ts), [`chain.ts`](src/chain.ts), [`StatusList.sol`](contracts/StatusList.sol) | `did:ethr` with the ERC-1056 registry on a local Hardhat chain; status lists keyed by the issuer's identity, so they survive a key rotation |
| 2. Discovery | [`discovery.ts`](src/discovery.ts) | An index of DIDs built from the registry's events; matching by skill id, not semantic |
| 3. Authentication | [`cards.ts`](src/cards.ts), [`challenge.ts`](src/challenge.ts) | Signed Agent Cards bound to their DID both ways; challenge with a VP; requests signed over nonces of the agent |
| 4. Trust evaluation | [`verification.ts`](src/verification.ts), [`endorsements.ts`](src/endorsements.ts), [`trust.ts`](src/trust.ts), [`risk.ts`](src/risk.ts) | Scores with their paths; the levels of risk from the facts of a booking and their bars; caps on the walk |
| 5. Authorization | [`constraints.ts`](src/constraints.ts), [`delegation.ts`](src/delegation.ts) | Chains of delegation credentials narrowed under the callee's published rules; signed terms for what is not a limit; cumulative budgets with atomic reservations. The example adds the user's approval of a plan (D0′) |
| 6. Recursive delegation | [`delegation.ts`](src/delegation.ts) | Chains of any length up to the callee's limit; the example's chains have two links (User → Coordinator → Agent) |
| 7. Signed exchanges and anchoring | [`merkle.ts`](src/merkle.ts), [`tasklog.ts`](src/tasklog.ts), [`cosign.ts`](src/cosign.ts), [`anchor.ts`](src/anchor.ts), [`TaskAnchor.sol`](contracts/TaskAnchor.sol), [`adk/`](src/adk/) | Signed leaves and receipts, conversation trees nested in the task tree, co-signing with a deadline, the anchor at the end of the task. Deeper nesting for sub-delegations, anchoring at every terminal state, checkpoints and batch roots are future work |
| 8. Audit | [`evidence.ts`](src/evidence.ts), [`verify-evidence.ts`](scripts/verify-evidence.ts) | Evidence bundles built from the log; their verification against the chain, as a function and as a command |
| 9. Feedback | | Task-completion credentials are future work |

## Limitations

- **A misbehaving agent stays trusted** until its issuer revokes its credential, or until an endorser revokes its endorsement of that issuer. There are no rulings: an audit proves what the agent signed, but it changes no score.
- **A root that pins no agent.** The user signs one root delegation per part of the task, for example the hotel, with its cap but without naming an agent or an offer. A coordinator could therefore engage several agents under the same root, for example two hotels. Each agent reserves the amount under the root's budget in its own ledger and cannot see what the others reserved.
  - The assistant's code prevents this: one plan per task, one offer per part, carried out once.
  - The log proves it afterwards: every D1 is a leaf of the anchored task log, so the log shows which agents were engaged under each root.
  - The user's approval of a plan (D0′) makes the agents enforce it too, for the plans she approves: it pins the agent, the offer and the price, booked once. A plan that needs no approval books under the roots themselves, and the cap still bounds what any single agent spends.
- **A cancellation does not restore a budget.** An agent's ledger keeps what was spent under a delegation even after a refund.
- **An audit does not check revocation.** It checks the delegations as they stood when the request was signed, but a status bit tells only its present state. The `StatusChanged` events of the StatusList contract tell when a bit was set.

## Future work

**Disputes.** Today the evidence can prove that an agent did not keep what it signed, and nothing follows from it on its own. The planned design:

- **Arbiter.** Agreed before the task, and named in the user's mandate and in the agent's card.
- **Registry.** An on-chain registry of rulings, published by the arbiter. Nothing personal goes on-chain: only a commitment to the task, H(taskId ‖ salt).
- **Penalty.**
  - It applies to the agent only, weighted by the verifier's trust t in the arbiter: score × Π(1 − w·t).
  - w = 0.5, so that one ruling from a fully trusted arbiter takes any agent below the lowest booking bar.
  - Rulings count for as long as a credential is valid.
- **No automatic penalty for the issuer.** A count of rulings punishes large issuers, and a rate can be inflated with dummy agents.
- **Preliminary implementation.** At the tag `disputes-prototype`.

**An anomaly rule** would raise the level of a booking from the history of the task, for example after a sudden change of agent or price. Today the level depends only on the facts the user confirmed.

## Breaking changes

This version changes the public API of the library:

- **Disputes, arbiters and rulings are removed.** They are [future work](#future-work), and nothing replaces them.
  - The modules `arbiters.ts` and `rulings.ts` are gone with everything they exported, for example `chooseArbiter`, `webOfTrustArbiterTrust`, `issueRulingCredential`, `publishRuling`, `registryRulingSource` and `overchargeV1`.
  - The contract `RulingRegistry` is gone, with `deployRulingRegistry`, `RULING_REGISTRY_ABI` and the name `rulingRegistry` in a deployment. A deployment has three contracts.
  - An agent's score is the score of its credential's issuer. `trustEvaluator` takes no `rulings`, and its details have no `issuerScore`, `rulings` or `ignoredRulings`. `W_AGENT`, `rulingFactor` and `agentScoreAfterRulings` are gone.
  - Agent Cards have no `acceptedArbiters`. The params of a card are strict, so a card that still declares it is refused with `invalid extension params`.
  - The terms `arbiters` and `arbiter` of a delegation have no meaning any more, and the reason `arbiter not accepted` is gone.
  - The older behaviour factor is gone too: `DisputeRulingCredential`, `issueDisputeRuling`, `rulingsBehaviourSource`, `behaviourFactor`, their types and constants, and the option `behaviour` of `trustEvaluator`.
- **Inclusion checks take the signed record, not its hash.**
  - `verifyInclusion`, `rootFromInclusionProof`, `nestedRootOf` and `verifyNestedInclusion` compute the leaf hash themselves, so an internal node can never pass as a leaf. Roots and proofs do not change.
  - The compiler does not notice an old call, since a record and a hash are both strings. Given a hash, `verifyInclusion` and `verifyNestedInclusion` now return `false`.
- **Evidence is for an audit.**
  - A bundle proves an answer of an agent, no longer any message. It gains the `request` it answers and, for a delegated action, the `delegations`, the `mandate` that an approval narrows and the agent's `card`. Bundles of the previous version do not verify.
  - `buildEvidence` finds all of them in the coordinator's log. The entry that logs a delegation must therefore hold the agent's signed card too, as `card`.
  - `verifyEvidence` makes every check it can and lists the ones that fail, instead of stopping at the first. New: `evidenceReport` and the command `verify-evidence`.
- **Co-signing is stricter.** An agent refuses a root unless its whole conversation is under it. An earlier root of the conversation is refused with `not the root of the whole conversation`.
- **Levels of risk replace the thresholds by amount.**
  - Removed: `TrustThresholds`, `DEFAULT_TRUST_THRESHOLDS`, `ActionRisk`, `thresholdFor`, `raiseThresholds` and the old `RiskLevel` (`quote`, `booking`, `high value`).
  - Also removed: the constraints `highValueAbove`, `minTrustQuote`, `minTrustBooking` and `minTrustHighValue`, with `TRUST_THRESHOLD_CONSTRAINTS`, `trustThresholdConstraints` and `trustThresholdsOf`.
  - Use [`risk.ts`](src/risk.ts) instead: `assessRisk`, `assessPerAgent`, `bookingRisk`, `effectiveLevel` and `BARS`. `RiskLevel` is now `low`, `medium` or `high`. A mandate records the facts, the levels and the user's changes in its signed `terms`.
- **Terms.** A delegation may carry signed `terms` (`DelegationTerms`), which the chain rules do not narrow. The term `narrows` names the root that an approval narrows.
- **Constraints.** The vocabulary gains the type `boolean`, e.g. `refundable` with the rule `equal`.
- **Development keys.** Keys derived from Hardhat's public mnemonic are refused on any chain other than 31337 (`assertDevelopmentChain`, `assertLocalChain`, `isHardhatDevelopmentKey`).
- **The example** asks for a cap per booking instead of one budget. Alice signs one root per part. The planner's `book` tool is replaced by `propose_plan` and `execute_plan`, and Alice's wallet gains the command `approve`. `trip:audit` replaces `trip:dispute` and `trip:arbiter`.

## References

- A2A Protocol specification: https://a2a-protocol.org/latest/specification/
- W3C Decentralized Identifiers (DIDs): https://www.w3.org/TR/did-core/
- W3C Verifiable Credentials Data Model 1.1, the version the library issues: https://www.w3.org/TR/vc-data-model-1.1/
- W3C Verifiable Credentials Data Model 2.0: https://www.w3.org/TR/vc-data-model-2.0/
- ERC-1056, the registry behind `did:ethr`: https://eips.ethereum.org/EIPS/eip-1056
- RFC 9162, Certificate Transparency 2.0, whose Merkle trees the task log uses: https://www.rfc-editor.org/rfc/rfc9162
- RFC 8785, the JSON Canonicalization Scheme: https://www.rfc-editor.org/rfc/rfc8785

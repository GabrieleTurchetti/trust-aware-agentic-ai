# End-to-End Example: Booking a Business Trip

## Scenario

Alice, a consultant based in Rome, has a client meeting in Milan on Thursday 12 November 2026. On Monday 2 November she asks her personal assistant agent:

> "Book me a return flight Rome–Milan for 12–13 November and one night in a hotel near the city centre. Total budget €500."

The Assistant knows no travel provider in advance. It discovers a travel booking agent (Booking). Booking in turn discovers an airline agent (ITA Airways) and a hotel agent (Grand Hotel) and delegates to both in parallel.

```mermaid
flowchart TB
    U["Alice"]
    C["Assistant agent<br/>A2A client"]
    B["Booking agent<br/>A2A server for the Assistant, A2A client for the agents below"]
    I["ITA Airways agent<br/>flight"]
    H["Grand Hotel agent<br/>hotel"]

    U --- C
    C --- B
    B --- I
    B --- H
```

This README was written as the specification of the scenario, before the implementation. The implementation follows the library at the repository root where the two differ: see [Deviations](#deviations). It is built in four milestones; the Web of Trust comes after them.

## Implementation status

Milestone 1 is implemented: identities, discovery and verification, without the Web of Trust. Every verifier accepts credentials only from a fixed list of trusted issuers.

| Phase | Status |
|---|---|
| [0. Setup](#phase-0-setup) | Implemented, except the endorsements (step 3) |
| [1. The Assistant finds and verifies Booking](#phase-1-the-assistant-finds-and-verifies-booking) | Implemented, with a fixed list of trusted issuers instead of a trust score |
| [2. The Assistant delegates to Booking](#phase-2-the-assistant-delegates-to-booking) | Partly: the task request is signed over Booking's nonce `m1`. Delegation chains: milestone 2 |
| [3. Booking finds and verifies its sub-agents](#phase-3-booking-finds-and-verifies-its-sub-agents) | Implemented, with fixed lists of trusted issuers. Airline B is rejected with `revoked credential`, Hotel B with `untrusted issuer` |
| [4. Sub-delegation with mutual verification](#phase-4-sub-delegation-with-mutual-verification) | Partly: the requests to ITA and Grand Hotel are signed over their nonces. D2a, D2b and the callees' verification of Booking: milestone 2 |
| [5. Execution and signed log](#phase-5-execution-and-signed-log) | Partly: ITA and Grand Hotel answer with offers and Booking returns the itinerary (€360). Signed messages, receipts and Merkle trees: milestone 3 |
| [6. Co-signing the task root](#phase-6-co-signing-the-task-root) | Not implemented yet (milestone 3) |
| [7. Anchoring](#phase-7-anchoring) | Not implemented yet (milestone 3) |
| [8. Feedback into the Web of Trust](#phase-8-feedback-into-the-web-of-trust) | Not implemented yet (Web of Trust) |
| [Dispute](#dispute) | Not implemented yet (milestone 4) |

The milestones:

1. **Identities, discovery and verification** (phases 0, 1 and 3): done.
2. **Delegation chains** (phases 2 and 4): D0 to D2b as delegation credentials, attenuation checks, mutual verification.
3. **Signed log and audit** (phases 5 to 7): signed messages and receipts, nested Merkle trees, anchoring.
4. **The dispute**, verified against the anchored root.

## How to run

Requirements: Node.js 26 (see [`.nvmrc`](../../.nvmrc) at the repository root; any Node ≥ 22.12 should work). Everything else is installed by npm, including Hardhat, ADK and the A2A SDK.

```bash
npm install                          # at the repository root: the library and its dependencies
cd examples/end_to_end
npm install                          # this example, which links the library from the repository root
cp .env.example .env                 # then put your Gemini API key in .env
npm run demo                         # the scenario; the Assistant uses Gemini
npm test                             # the tests: no LLM, no API key
```

Other ways to run the demo, which can be combined:

```bash
npm run demo -- --deterministic      # the Assistant uses a rule-based model: no LLM, no key
npm run demo -- --no-trust           # the same agents without the trust layer: the baseline
npm run demo -- "<request>"          # another request from Alice
```

| Variable | Used by | Default |
|---|---|---|
| `GOOGLE_API_KEY` | `npm run demo`. If it is missing, the demo stops with a message saying how to set it | — |
| `GEMINI_MODEL` | `npm run demo` | `gemini-3.8-flash` |

The demo reads them from `.env` ([`.env.example`](.env.example) is the template). Variables already set in the environment take precedence. `.env` is ignored by git.

The demo and the tests start a local chain and the five agent processes, and stop them at the end: one command each. The demo uses port 8560 for the chain and 9201 to 9205 for the agents. The tests use 8561, 8562 and 9301 to 9315, so they can run while a demo is running. Nothing leaves localhost, except the Gemini API calls of `npm run demo`.

The demo prints every step. The agents' lines are prefixed with their name, e.g. `[Booking agent]`. Every check is printed and appended as one JSON line to `events/<run>.jsonl`, a file written by all the processes of the run.

This example is a separate npm project. Its `package.json` depends on the library with `"trust-aware-agentic-ai": "file:../.."`, so npm links the repository root instead of copying it. ADK and the A2A SDK are dependencies of the library, installed at the repository root: the agents of this example use that same copy, which Node finds in the root's `node_modules`. The agents and the library's ADK integration therefore share one ADK.

## Cast

### Agents

| Agent | DID | A2A role | Skill credential (issuer) |
|---|---|---|---|
| Assistant | `did:example:assistant` | Client | — |
| Booking agent | `did:example:booking` | Server for the Assistant, client for ITA and Grand Hotel | `travel-booking` (Travel Agency Licensing Body) |
| ITA Airways agent | `did:example:ita` | Server | `flight-booking` (Civil Aviation Authority) |
| Grand Hotel agent | `did:example:grandhotel` | Server | `hotel-booking` (Regional Hotel Registry) |
| Airline B agent | `did:example:airline-b` | Candidate, rejected | `flight-booking` (Civil Aviation Authority), **revoked** |
| Hotel B agent | `did:example:hotel-b` | Candidate, rejected | `hotel-booking` (Acme Certifications) |

Alice is the DID controller of the Assistant. Every other agent's DID is controlled by the organization operating it.

### Issuers

| Issuer | DID | Issues |
|---|---|---|
| National Tourism Authority | `did:example:tourism-authority` | Endorsements of other issuers (not implemented yet: Web of Trust) |
| Travel Agency Licensing Body | `did:example:travel-licensing` | `travel-booking` credentials to travel agencies |
| Civil Aviation Authority | `did:example:caa` | `flight-booking` credentials to airlines |
| Regional Hotel Registry | `did:example:hotel-registry` | `hotel-booking` credentials to licensed hotels |
| Acme Certifications | `did:example:acme-cert` | `hotel-booking` credentials (unknown to every verifier in this example) |

### Endorsements

> **Not implemented yet** (Web of Trust). Milestone 1 has no National Tourism Authority and no endorsements: see [Trust policies](#trust-policies).

Endorsements are VCs held by the endorsed issuer, which hands copies to the agents it certifies so they can include them in their VPs.

| ID | Endorser → endorsed | Scope | Weight |
|---|---|---|---|
| E1 | National Tourism Authority → Regional Hotel Registry | `hotel-booking` | 0.9 |
| E2 | National Tourism Authority → Travel Agency Licensing Body | `travel-booking` | 0.9 |

### Trust policies

In milestone 1, without the Web of Trust, every verifier accepts credentials only from a fixed list of trusted issuers:

| Verifier | Trusted issuers | Used in milestone 1 |
|---|---|---|
| Assistant | Travel Agency Licensing Body | yes, to verify Booking |
| Booking agent | Civil Aviation Authority, Regional Hotel Registry | yes, to verify the airlines and the hotels |
| ITA Airways agent | Civil Aviation Authority, Travel Agency Licensing Body | no: the callees verify Booking from milestone 2 |
| Grand Hotel agent | Travel Agency Licensing Body | no: the callees verify Booking from milestone 2 |

The trust anchors, endorsement hops and scores below belong to the Web of Trust and are **not implemented yet**.

| Verifier | Trust anchors |
|---|---|
| Assistant | Travel Agency Licensing Body |
| Booking agent | Civil Aviation Authority, National Tourism Authority |
| ITA Airways agent | Civil Aviation Authority, Travel Agency Licensing Body |
| Grand Hotel agent | National Tourism Authority |

All verifiers use the same illustrative parameters:

- trust anchors have trust 1.0;
- each endorsement hop multiplies trust by the endorsement weight and by a decay factor of 0.9;
- at most one endorsement hop is allowed;
- the acceptance threshold is 0.7.

### Delegations

> **Not implemented yet** (milestone 2).

| ID | Delegator → delegatee | Allowed actions | Constraints | Budget | Expires |
|---|---|---|---|---|---|
| D0 | Alice → Assistant | travel and accommodation | Rome–Milan trip, 12–13 Nov 2026 | €500 | 9 Nov 2026 |
| D1 | Assistant → Booking | flight and hotel booking | same trip | €500 | 2 Nov 2026, 18:00 |
| D2a | Booking → ITA | flight booking | return Rome–Milan, passenger Alice | €300 | 2 Nov 2026, 16:00 |
| D2b | Booking → Grand Hotel | hotel booking | 1 night 12–13 Nov, guest Alice | €150 | 2 Nov 2026, 16:00 |

Each delegation is a credential signed by the delegator. It names the delegatee's DID and references the hash of its parent. Every link narrows the one before it.

## Sequence overview

```mermaid
sequenceDiagram
    autonumber
    participant U as Alice
    participant C as Assistant
    participant B as Booking agent
    participant I as ITA Airways agent
    participant H as Grand Hotel agent
    participant L as Blockchain

    U->>C: Goal + delegation D0
    Note over C: Discovery in local index
    C->>L: Resolve Booking DID, issuer key, status
    C->>B: Fetch Agent Card, nonce n1
    B-->>C: VP(n1) + nonce m1
    C->>B: Task T1 signed over m1 + chain [D0, D1]
    B-->>C: Receipt
    Note over B: Discovery and on-chain checks, Airline B and Hotel B rejected
    par Flight branch
        B->>I: Nonce n2
        I-->>B: VP(n2) + nonce m2
        B->>I: Task T2 + VP(m2) + chain [D0, D1, D2a]
        I-->>B: Receipt
        I-->>B: Response (PNR) + R_ita
        B-->>I: Receipt
    and Hotel branch
        B->>H: Nonce n3
        H-->>B: VP(n3) with endorsement E1 + nonce m3
        B->>H: Task T3 + VP(m3) + chain [D0, D1, D2b]
        H-->>B: Receipt
        H-->>B: Response (reservation) + R_hotel
        B-->>H: Receipt
    end
    B-->>C: Itinerary + R_booking
    C-->>B: Receipt
    C->>B: ROOT_T1 + proof (co-sign request)
    par Co-sign flight branch
        B->>I: ROOT_T1 + proof
        I-->>B: Signature
    and Co-sign hotel branch
        B->>H: ROOT_T1 + proof
        H-->>B: Signature
    end
    B-->>C: Signatures of Booking, ITA, Grand Hotel
    C->>L: Anchor ROOT_T1 + signatures
    C-->>B: Tx hash + completion credential
    B-->>I: Tx hash + completion credential
    B-->>H: Tx hash + completion credential
```

## Phase 0: setup

1. All agents and issuers register their DIDs on-chain. Each agent's DID document lists its keys and a service endpoint pointing to its Agent Card.
2. Issuers issue skill credentials to the agents and publish their revocation status lists on-chain. The Civil Aviation Authority has revoked Airline B's credential, so its bit in the status list is set to 1.
3. The National Tourism Authority issues endorsements E1 and E2.
4. Each agent publishes a signed Agent Card that declares the SSI extension.
5. The Assistant's local index has crawled the on-chain registry and the Agent Cards it references.

> **Milestone 1:** steps 1, 2, 4 and 5 are implemented; step 3 is not (Web of Trust). The JSON below uses the notation of the specification. The actual card, credential and status entry are in [How milestone 1 works](#how-milestone-1-works), and the differences in [Deviations](#deviations).

**Grand Hotel's Agent Card:**

```json
{
  "name": "Grand Hotel booking agent",
  "description": "Checks availability and books rooms at Grand Hotel, Milan",
  "version": "1.0.0",
  "skills": [
    {
      "id": "hotel-booking",
      "name": "Hotel room booking",
      "description": "Books rooms for given dates and guests",
      "tags": ["hotel", "milan"]
    }
  ],
  "capabilities": {
    "extensions": [
      {
        "uri": "https://example.org/a2a/ext/ssi-trust/v1",
        "description": "DID binding, VP exchange and delegation chains",
        "required": true,
        "params": {
          "did": "did:example:grandhotel",
          "credentialFormats": ["application/vc+jwt"],
          "attestedSkills": ["hotel-booking"]
        }
      }
    ]
  },
  "signatures": [
    {
      "protected": "<base64url header: alg ES256, kid did:example:grandhotel#key-1>",
      "signature": "<base64url signature over the JCS-canonicalized card>"
    }
  ]
}
```

**Grand Hotel's skill credential:**

```json
{
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  "type": ["VerifiableCredential", "SkillCredential"],
  "issuer": "did:example:hotel-registry",
  "validFrom": "2026-01-01T00:00:00Z",
  "validUntil": "2027-01-01T00:00:00Z",
  "credentialSubject": {
    "id": "did:example:grandhotel",
    "skill": "hotel-booking",
    "licence": "Licensed accommodation, Milan"
  },
  "credentialStatus": {
    "type": "BitstringStatusListEntry",
    "statusPurpose": "revocation",
    "statusListIndex": "1207",
    "statusListCredential": "<on-chain status list of did:example:hotel-registry>"
  }
}
```

**Endorsement E1** (not implemented yet: Web of Trust):

```json
{
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  "type": ["VerifiableCredential", "EndorsementCredential"],
  "issuer": "did:example:tourism-authority",
  "validUntil": "2027-12-31T23:59:59Z",
  "credentialSubject": {
    "id": "did:example:hotel-registry",
    "trustedFor": ["hotel-booking"],
    "weight": 0.9
  }
}
```

## Phase 1: the Assistant finds and verifies Booking

1. **Discovery.** From Alice's goal, the Assistant derives the skill `travel-booking` and queries its local index. Booking matches.
2. **Re-verification on-chain.** The Assistant resolves `did:example:booking`, then fetches the Agent Card from the endpoint listed in the DID document. It verifies the card's JWS: the card is JCS-canonicalized and the key is taken from the DID document. It also checks the two-way binding between card and DID: the card names the DID in its extension params, and the DID document points to the card URL.
3. **Challenge.** The Assistant activates the SSI extension and sends nonce `n1`.
4. **Presentation.** Booking replies with a VP signed over `n1` that contains its `travel-booking` credential. It also sends a nonce `m1` of its own.
5. **Verification.** The Assistant checks:
   - the VP signature and the nonce;
   - the VC signature, with the issuer key resolved on-chain;
   - the validity period;
   - the status bit, which is 0;
   - that the subject is `did:example:booking`;
   - that the skill is `travel-booking`.
6. **Trust.** The issuer is the Travel Agency Licensing Body, one of the Assistant's anchors. Trust is 1.00, so Booking is accepted.

> **Milestone 1:** the Travel Agency Licensing Body is in the Assistant's list of trusted issuers, so Booking is accepted. There is no trust score.

## Phase 2: the Assistant delegates to Booking

> **Partly implemented.** The Assistant signs its task request over `m1`, without a delegation chain, and Booking verifies the signature and the nonce before the request reaches its agent. D0, D1 and the chain checks: milestone 2. Receipts: milestone 3.

1. The Assistant creates D1. It sends task request T1, signed and including `m1`, together with the chain [D0, D1].
2. Booking verifies the chain:
   - D0 is signed by Alice's DID, with the Assistant as delegatee;
   - D1 is signed by the Assistant, with Booking as delegatee;
   - D1 is a subset of D0;
   - nothing is expired or revoked;
   - the request falls within D1.

   The signature over `m1` proves that the request is fresh and comes from the delegatee named in D0.
3. Booking returns a signed receipt. Logged events: A1 (request) and A2 (receipt).

## Phase 3: Booking finds and verifies its sub-agents

Booking now acts as an A2A client for two new tasks, T2 (flight) and T3 (hotel), while T1 is still in progress. For each branch it repeats Phase 1, with these results:

| Candidate | Card and VP | VC issuer | Status | Trust path (Booking's policy) | Score | Outcome |
|---|---|---|---|---|---|---|
| ITA Airways agent | valid | Civil Aviation Authority | valid | anchor | 1.00 | accepted |
| Airline B agent | valid | Civil Aviation Authority | revoked | — | — | rejected: revoked credential |
| Grand Hotel agent | valid | Regional Hotel Registry | valid | Tourism Authority (anchor) → E1 (0.9) → Registry | 0.9 × 0.9 = 0.81 | accepted |
| Hotel B agent | valid | Acme Certifications | valid | none | 0 | rejected: no trust path |

Two things to note:

- **Validity is not trust.** Hotel B's credential is cryptographically perfect, and it is still rejected.
- **The holder supplies the trust path.** Booking does not know the Regional Hotel Registry. Grand Hotel includes endorsement E1 in its VP, so Booking can build the path from one of its own anchors, much like a TLS server sending its intermediate certificates.

> **Milestone 1:** the outcomes are the same, with fixed lists of trusted issuers instead of trust paths. Grand Hotel is accepted because Booking trusts the Regional Hotel Registry directly, without E1. Hotel B is rejected with `untrusted issuer`. Booking then sends the flight search to ITA and the hotel search to Grand Hotel, in parallel. The first note above holds; the second one belongs to the Web of Trust, not implemented yet.

## Phase 4: sub-delegation with mutual verification

> **Partly implemented.** Booking signs T2 and T3 over `m2` and `m3`, and ITA and Grand Hotel verify the signature and the nonce. Booking's VP, D2a, D2b and the callees' checks of the caller and of the chain: milestone 2.

1. Booking creates D2a (to ITA, €300) and D2b (to Grand Hotel, €150). Both are subsets of D1.
2. Each callee issued a nonce during the challenge: `m2` from ITA, `m3` from Grand Hotel. Booking signs each task request over that nonce and sends it with its own VP and the full delegation chain:
   - to ITA: T2 + VP(`m2`) + [D0, D1, D2a]
   - to Grand Hotel: T3 + VP(`m3`) + [D0, D1, D2b]
3. The callees verify the caller:

| Verifier | Caller credential | Trust path (verifier's policy) | Score | Chain check | Outcome |
|---|---|---|---|---|---|
| ITA Airways agent | `travel-booking` from Travel Agency Licensing Body | anchor | 1.00 | D2a ⊆ D1 ⊆ D0 | accepted |
| Grand Hotel agent | `travel-booking` from Travel Agency Licensing Body | Tourism Authority (anchor) → E2 (0.9) → Licensing Body | 0.81 | D2b ⊆ D1 ⊆ D0 | accepted |

4. Both callees return signed receipts.

**D2b:**

```json
{
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  "type": ["VerifiableCredential", "DelegationCredential"],
  "issuer": "did:example:booking",
  "validUntil": "2026-11-02T16:00:00+01:00",
  "credentialSubject": {
    "id": "did:example:grandhotel",
    "onBehalfOf": "did:example:Alice",
    "actions": ["hotel.reserve"],
    "constraints": {
      "city": "Milan",
      "checkIn": "2026-11-12",
      "checkOut": "2026-11-13",
      "guest": "did:example:Alice",
      "maxAmountEUR": 150
    },
    "parent": "<sha256 of D1>"
  }
}
```

## Phase 5: execution and signed log

> **Partly implemented.** ITA and Grand Hotel answer Booking's searches with offers (€240 and €120 the cheapest), and Booking returns the itinerary (€360) to the Assistant. They create no PNR or reservation, and nothing is signed or logged in a Merkle tree yet: milestone 3.

ITA and Grand Hotel do the work and log their internal steps:

- **ITA:** availability query (I1), fare selected at €240 (I2), PNR `ABC123` created (I3). ITA computes `R_ita`, signs it and returns it with its response.
- **Grand Hotel:** availability query (H1), reservation `GH-7781` created at €120 (H2). It returns the signed `R_hotel` with its response.

Booking assembles the itinerary (total €360), computes and signs `R_booking`, and responds to the Assistant. The Assistant returns a receipt, and task T1 reaches the state *completed*.

Every request and response is signed by its sender, and every receipt by its receiver. Each leaf has this shape:

```json
{
  "taskId": "T1",
  "seq": 8,
  "step": "response",
  "subtask": "T3",
  "from": "did:example:grandhotel",
  "to": "did:example:booking",
  "payloadHash": "<sha256(salt || payload)>",
  "authorization": "<sha256 of D2b>",
  "timestamp": "2026-11-02T15:04:10+01:00",
  "signature": "<signature by did:example:grandhotel#key-1>"
}
```

**The resulting nested Merkle trees:**

```mermaid
flowchart LR
    subgraph ASSISTANT["Assistant's tree"]
        ROOT["ROOT_T1<br/>co-signed, anchored on-chain"]
        A1["A1 · request T1<br/>Assistant → Booking"]
        A2["A2 · receipt of A1<br/>signed by Booking"]
        A3["A3 · response T1<br/>Booking → Assistant, €360"]
        A4["A4 · receipt of A3<br/>signed by Assistant"]
        A5["A5 · R_booking<br/>subtree root, signed by Booking"]
    end

    subgraph BOOKING["Booking's tree"]
        B1["B1 · request T2<br/>Booking → ITA"]
        B2["B2 · receipt of B1<br/>signed by ITA"]
        B3["B3 · request T3<br/>Booking → Grand Hotel"]
        B4["B4 · receipt of B3<br/>signed by Grand Hotel"]
        B5["B5 · response T2<br/>ITA → Booking<br/>PNR ABC123, €240"]
        B6["B6 · receipt of B5<br/>signed by Booking"]
        B7["B7 · R_ita<br/>subtree root, signed by ITA"]
        B8["B8 · response T3<br/>Grand Hotel → Booking<br/>GH-7781, €120"]
        B9["B9 · receipt of B8<br/>signed by Booking"]
        B10["B10 · R_hotel<br/>subtree root, signed by Grand Hotel"]
    end

    subgraph ITA["ITA's tree"]
        I1["I1 · availability query"]
        I2["I2 · fare selected, €240"]
        I3["I3 · PNR ABC123 created"]
    end

    subgraph HOTEL["Grand Hotel's tree"]
        H1["H1 · availability query"]
        H2["H2 · reservation GH-7781<br/>created, €120"]
    end

    ROOT --- A1
    ROOT --- A2
    ROOT --- A3
    ROOT --- A4
    ROOT --- A5
    A5 --- B1
    A5 --- B2
    A5 --- B3
    A5 --- B4
    A5 --- B5
    A5 --- B6
    A5 --- B7
    A5 --- B8
    A5 --- B9
    A5 --- B10
    B7 --- I1
    B7 --- I2
    B7 --- I3
    B10 --- H1
    B10 --- H2

    classDef anchored fill:#EEEDFE,stroke:#534AB7,color:#26215C
    classDef subroot fill:#E1F5EE,stroke:#0F6E56,color:#04342C
    class ROOT anchored
    class A5,B7,B10 subroot
```

The highlighted nodes `A5`, `B7` and `B10` are subtree roots: each one is a leaf of its parent's tree and, at the same time, the root of the tree it links to. Hashes are computed bottom-up: first the ITA and Grand Hotel trees, then Booking's tree, then the Assistant's tree. Only `ROOT_T1` is written on-chain.


**Who stores what:**

| Agent | Stores |
|---|---|
| Assistant | A1–A5, with payloads and salts |
| Booking agent | B1–B10, with payloads and salts |
| ITA Airways agent | I1–I3, with payloads and salts |
| Grand Hotel agent | H1–H2, with payloads and salts |

No agent sees the contents of another agent's subtree. The Assistant only sees `R_booking`, and Booking only sees `R_ita` and `R_hotel`.

## Phase 6: co-signing the task root

> **Not implemented yet** (milestone 3).

1. The Assistant computes the task root `ROOT_T1` over A1–A5. It sends `ROOT_T1` to Booking together with the proof `π_booking`, i.e. the sibling hashes linking A5 to `ROOT_T1`.
2. Booking checks that `R_booking` is included unchanged. Then, in parallel, it forwards `ROOT_T1` to its children with extended proofs:
   - to ITA: `π_ita` = siblings of B7 within Booking's tree, followed by `π_booking`;
   - to Grand Hotel: `π_hotel` = siblings of B10 within Booking's tree, followed by `π_booking`.
3. ITA and Grand Hotel each check that their subtree root is included unchanged. Each then signs `ROOT_T1` together with the task ID and returns the signature to Booking.
4. Booking adds its own signature and returns all three signatures to the Assistant, which signs last.

**Result:** four signatures over the same root. If a participant does not answer before a deadline, the Assistant anchors anyway and records the missing signer.

**Side effect:** the co-signing round has already delivered to every participant its full inclusion proof, so no separate proof distribution is needed.

## Phase 7: anchoring

> **Not implemented yet** (milestone 3).

The Assistant writes one transaction to the registry contract, which emits:

```
TaskAnchored(
  taskId     = T1,
  root       = ROOT_T1,
  anchoredBy = did:example:assistant,
  signers    = [assistant, booking, ita, grandhotel],
  sigBundle  = hash of the four signatures
)
```

The block timestamp fixes the time of the anchor. The Assistant sends the transaction hash down the tree, and Booking forwards it to ITA and Grand Hotel.

Each participant now holds, for its own events:

- payloads and salts;
- the inclusion proof up to `ROOT_T1`;
- the counterparties' receipts;
- the signature bundle;
- the transaction hash.

In a future dispute, nobody depends on anyone else to produce evidence.

## Phase 8: feedback into the Web of Trust

> **Not implemented yet** (Web of Trust).

Each caller issues a task-completion credential to its callee:

| Issuer → holder | Task | Evidence |
|---|---|---|
| Assistant → Booking | T1 | tx hash, `ROOT_T1` |
| Booking → ITA | T2 | tx hash, `ROOT_T1`, `R_ita` with `π_ita` |
| Booking → Grand Hotel | T3 | tx hash, `ROOT_T1`, `R_hotel` with `π_hotel` |

**Booking → Grand Hotel:**

```json
{
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  "type": ["VerifiableCredential", "TaskCompletionCredential"],
  "issuer": "did:example:booking",
  "validFrom": "2026-11-02T15:10:00+01:00",
  "credentialSubject": {
    "id": "did:example:grandhotel",
    "task": "T3",
    "skill": "hotel-booking",
    "outcome": "completed"
  },
  "evidence": [
    {
      "type": ["AnchoredTaskEvidence"],
      "anchorTx": "<transaction hash>",
      "taskRoot": "<ROOT_T1>",
      "subtreeRoot": "<R_hotel>",
      "inclusionProof": ["<hash>", "<hash>", "<hash>"]
    }
  ]
}
```

**How it is used later.** Three weeks later, Bob's assistant considers Grand Hotel for another trip. Alongside its skill credential, Grand Hotel's VP now contains the completion credential from Booking. Bob's assistant verifies the evidence, i.e. that the subtree root is included in an anchored root, without seeing any task content. It then weights the credential according to how much it trusts Booking as an issuer. Completion credentials from issuers with no trust path are ignored, which limits Sybil attacks.

## Dispute

> **Not implemented yet** (milestone 4).

At check-in on 12 November, Grand Hotel's front desk claims that the booked rate was €220, not €120. On Alice's behalf, the Assistant asks Booking for evidence. Booking presents to an arbiter:

1. leaf B8 (Grand Hotel's response: reservation `GH-7781`, €120), with its payload and salt;
2. the inclusion proof from B8 to `ROOT_T1`: the siblings within Booking's tree, then `π_booking`;
3. the transaction hash and the signature bundle.

The arbiter checks that:

- the payload and salt hash to the `payloadHash` in B8;
- B8 is signed with a key listed in Grand Hotel's DID document;
- the proof leads from B8 to `ROOT_T1`, and `ROOT_T1` is the root anchored on 2 November;
- Grand Hotel's own signature over `ROOT_T1` is in the bundle.

Grand Hotel signed the €120 confirmation and later co-signed the root that contains it, so it cannot deny the rate. Nothing else is revealed: the flight details and the other exchanges stay hidden behind their hashes.

## How milestone 1 works

### Agents and processes

| Agent | Runs in | Port (demo) | ADK agent | Skill credential | Trusted issuers |
|---|---|---|---|---|---|
| Assistant | the demo or test process | — | `LlmAgent` with the `book_trip` tool: Gemini, or the rule-based model | — | Travel Agency Licensing Body |
| Booking agent | its own process | 9201 | `BaseAgent`, no LLM | `travel-booking`, Travel Agency Licensing Body | Civil Aviation Authority, Regional Hotel Registry |
| ITA Airways agent | its own process | 9202 | `BaseAgent`, no LLM | `flight-booking`, Civil Aviation Authority | not used yet |
| Airline B agent | its own process | 9203 | `BaseAgent`, no LLM | `flight-booking`, Civil Aviation Authority, revoked | — |
| Grand Hotel agent | its own process | 9204 | `BaseAgent`, no LLM | `hotel-booking`, Regional Hotel Registry | not used yet |
| Hotel B agent | its own process | 9205 | `BaseAgent`, no LLM | `hotel-booking`, Acme Certifications | — |

Every agent has its own Veramo agent, with its own SQLite database and keys. The agents talk to each other only over A2A, with JSON-RPC over HTTP on localhost, and each one reads the chain through its own connection. The providers answer from mock catalogues. Airline B (€210) and Hotel B (€95) are cheaper than ITA (€240) and Grand Hotel (€120) on purpose, so that a Booking agent without the trust layer picks them.

### Code layout

The trust layer is in the library at the repository root. This folder holds only the agents, the scenario, its tests and this README.

```
repository root: the trust-aware-agentic-ai library
  src/
    jws.ts            JCS canonicalization; JWS signed with a did:ethr key (ES256K, kid = DID URL of the key),
                      verified with the key the signer's DID document lists now
    cards.ts          SSI extension; Agent Card signing and verification: signature, current key, two-way binding, skill
    discovery.ts      crawler of the ERC-1056 registry; local index from skills to DIDs
    challenge.ts      nonce store; presentation over the client's nonce; task request signed over the server's nonce
    adk/              entry point trust-aware-agentic-ai/adk: the only code that depends on ADK and the A2A SDK
      server.ts       serves an ADK agent with the SSI extension: signed card, interception of the requests,
                      verified caller in the request metadata
      client.ts       verifies an agent (DID → card → challenge) and calls it through a RemoteA2AAgent
                      that signs its request
    actor.ts, identity.ts, credentials.ts, status.ts, verification.ts, events.ts, chain.ts
                      Veramo agents, DIDs, credentials, on-chain status list, checks, event log, local chain

examples/end_to_end: this example
  src/
    cast.ts           agents, issuers, skills, trusted issuers, ports, expected outcomes
    trip.ts           what the agents exchange; the providers' catalogues
    setup.ts          phase 0: chain, DIDs, Agent Card endpoints, credentials, revocation
    agent.ts          entry point of an agent process: Booking or a provider
    providers.ts      ITA Airways, Airline B, Grand Hotel and Hotel B
    booking.ts        Booking
    assistant.ts      the Assistant and its book_trip tool
    models.ts         Gemini from the environment; the rule-based model
    launcher.ts       starts and stops the agent processes
    scenario.ts       the scenario, piece by piece, for the demo and the tests
    demo.ts           npm run demo
  tests/
    scenario.test.ts  with the trust layer
    baseline.test.ts  without the trust layer
    assistant.test.ts the rule-based model, the validation of its arguments, the catalogues, a missing API key
```

### Setup

1. A Hardhat node starts on `127.0.0.1:8560` (chain id 31337). Hardhat account #0 deploys the ERC-1056 registry and the `StatusList` contract of the library.
2. Ten actors get a `did:ethr:development:0x…`: four issuers, the Assistant and the five server agents. Each one has a Veramo agent with its own database in `data/` and its own secret for the private key store. The secret of a server agent is handed later only to that agent's process, in the `AGENT_SECRET_KEY` environment variable.
3. Each server agent adds an `AgentCard` service to its DID document, pointing to `http://localhost:<port>/.well-known/agent-card.json`. This is one `setAttribute` transaction on the registry, signed by the agent's key. The Assistant checks that the service appears in the resolved document.
4. Each issuer issues the skill credentials, with an entry in its on-chain status list, and each holder stores its credential in its own database.
5. The Civil Aviation Authority revokes Airline B's credential with one `setStatus` transaction.
6. The setup writes `data/deployment.json`: the chain, the contracts, every DID and the ports. The agent processes read it.

Then the agent processes start. Each one opens its own Veramo agent, reads its credential, builds its Agent Card, signs it with its key and serves it. Finally the Assistant builds its local index.

### Agent Cards

Grand Hotel's card, as it serves it (DID shortened):

```json
{
  "name": "Grand Hotel agent",
  "description": "Checks availability and books rooms at Grand Hotel, Milan",
  "protocolVersion": "0.3.0",
  "version": "1.0.0",
  "skills": [
    {
      "id": "hotel-booking",
      "name": "Hotel room booking",
      "description": "Books rooms for given dates and guests",
      "tags": ["hotel", "milan"]
    }
  ],
  "url": "http://localhost:9204/jsonrpc",
  "preferredTransport": "JSONRPC",
  "capabilities": {
    "extensions": [
      {
        "uri": "https://example.org/a2a/ext/ssi-trust/v1",
        "description": "DID binding, VP exchange and delegation chains",
        "required": true,
        "params": {
          "did": "did:ethr:development:0x03a5…",
          "credentialFormats": ["application/vc+jwt"],
          "attestedSkills": ["hotel-booking"]
        }
      }
    ],
    "stateTransitionHistory": false,
    "pushNotifications": false,
    "streaming": true
  },
  "defaultInputModes": ["text/plain", "application/json"],
  "defaultOutputModes": ["text/plain", "application/json"],
  "additionalInterfaces": [{ "url": "http://localhost:9204/jsonrpc", "transport": "JSONRPC" }],
  "signatures": [
    {
      "protected": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6ZXRocjpkZXZlbG9wbWVudDoweDAzYTUy…",
      "signature": "mNIxIxkFeq4PVGi6Us3bgEOHELXH87z4OeJdFNtSXOEGO0naZ_oSJCcVdsmWB-_eAyjaGXgK2gtx7Evad1TlQg"
    }
  ]
}
```

The signature is a JWS with a detached payload (RFC 7515, appendix F). `protected` is the base64url header `{"alg":"ES256K","kid":"did:ethr:development:0x03a5…#controllerKey"}`. `signature` is the ES256K signature over `protected`, a dot and the base64url JCS serialization (RFC 8785) of the card without `signatures`.

A client verifies a card starting from a DID, with `resolveAndVerifyAgentCard` in [`src/cards.ts`](../../src/cards.ts):

1. it resolves the DID on-chain and takes the URL of its `AgentCard` service;
2. it fetches the card at that URL, refusing redirects;
3. the card declares the SSI extension and names the same DID;
4. one of its signatures verifies with the key named by `kid`, which the DID document must list now under `assertionMethod`. A key removed by an owner change no longer counts;
5. the DID document lists the URL the card was fetched from;
6. the card lists the requested skill, and the extension attests it.

| Step | Reason on failure |
|---|---|
| Resolution, service | `DID resolution failed`, `service endpoint missing` |
| Fetching the card | `Agent Card unavailable` |
| Extension and DID, URL in the DID document | `Agent Card not bound to DID` |
| Signature | `unsigned Agent Card`, `invalid Agent Card signature`, `Agent Card key not in DID document` |
| Skill | `skill not in Agent Card` |

### Discovery

`crawlRegistry` in [`src/discovery.ts`](../../src/discovery.ts) reads the `DIDAttributeChanged` events of the registry and keeps the identities that set a `did/svc/AgentCard` attribute. It resolves each one to get its current services, fetches the cards and indexes them by the skills they list. A card is indexed under the DID it names, but only if that DID stands for the identity that registered the service. The index is untrusted: a client takes only the DIDs from it, then resolves and verifies everything again. The Assistant builds its index at the end of the setup. Booking builds its own on its first task, leaving itself out.

### The challenge over A2A

The SSI messages travel in the request-level metadata of A2A messages, `params.metadata`, under the extension URI. The client activates the extension with the `X-A2A-Extensions` header. A server with the trust layer refuses any request that does not activate it.

| Step | A2A | Metadata under `https://example.org/a2a/ext/ssi-trust/v1` |
|---|---|---|
| Client → server | `message/send` | `{"type":"challenge","did":"<client DID>","nonce":"<n>"}` |
| Server → client | a `Message`; the agent does not run | `{"type":"challenge-response","did":"<server DID>","presentation":"<VP JWT>","nonce":"<m>"}` |
| Client → server | `message/stream`, sent by ADK's `RemoteA2AAgent` | `{"type":"task-request","request":"<JWS>"}` |

The presentation is signed over `n` (`nonce` claim) and addressed to the client (`aud` claim). The client verifies it with the library's `verifyPresentation`: signatures, nonce, audience, the credential, its status bit on-chain, the skill and the trusted issuers. It also checks that the holder is the DID it is verifying (`holder mismatch` otherwise). The agent is accepted only if the card and the presentation both pass.

The task request is a compact JWS signed by the client's key, with the claims `iss` (client DID), `aud` (server DID), `nonce` (`m`), `jti` (the A2A message id), `iat`, `exp` (120 s later) and `content` (base64url SHA-256 of the JCS serialization of the message parts). ADK builds the A2A message, then the client adds the signed request in a `beforeRequestCallback` of the `RemoteA2AAgent`.

On the server, `serveSsiAgent` in [`src/adk/server.ts`](../../src/adk/server.ts) intercepts `message/send` and `message/stream` in a subclass of ADK's `AdkDefaultRequestHandler`, before the agent runs. It answers a challenge itself. For any other request it checks that:

- the JWS verifies with the key that the DID in `iss` lists now under `authentication`;
- it is addressed to the server and not expired;
- `jti` and `content` match the message that carried it;
- its nonce was issued by the server to that DID, and not used before.

Then it replaces the extension's metadata with `{"type":"verified-request","caller":"<client DID>","nonce":"<m>"}`, which the ADK agent reads with `verifiedCaller(ctx)`. Otherwise it answers with a JSON-RPC error, and the agent never runs.

| Reason on failure | |
|---|---|
| `SSI extension required` | the request does not activate the extension |
| `missing signed request` | no task request in the metadata |
| `invalid request signature`, `DID resolution failed` | the JWS does not verify with a current key of `iss` |
| `request audience mismatch`, `expired request`, `request content mismatch` | the claims do not fit the request |
| `unknown nonce`, `nonce already used`, `expired nonce` | the nonce was not issued to `iss`, was used before (a replay), or expired |

### Who decides

The Assistant's model only fills the arguments of `book_trip` and words the answer. Discovery, verification and acceptance happen in the tool and in the library, with deterministic code. The model's arguments are validated like any other untrusted input, and so are the Agent Cards and the messages from other agents.

### Event log

Every process of a run appends to the same file, `events/<name>-<timestamp>-<runId>.jsonl`, one JSON line per check:

| Check | Made by | Phase |
|---|---|---|
| `AgentCard service in DID document (X)` | the Assistant, during the setup | `phase 0` |
| `Agent Card (X)`, `presentation (X)`, `selection (X)` | the Assistant for Booking; Booking for the providers | `phase 1`, `phase 3` |
| `signed request (X)` | the server that received the request: Booking, ITA, Grand Hotel | `phase 1`, `phase 3` |
| `expected outcome (X)` | the scenario, at the end | `outcome` |

`selection` is the decision on a candidate. `expected outcome` compares it with what the trust policies must decide, and records `expected` and `pass`. These expectations do not change without the trust layer, so the event log of the baseline counts Airline B and Hotel B as false accepts. A line looks like this:

```json
{"ts":"…","runId":"6df57f9e","phase":"phase 3","check":"presentation (Airline B agent)","verifier":"did:ethr:development:0x0212…","holder":"did:ethr:development:0x03e2…","ok":false,"reason":"revoked credential","durationMs":174.82,"details":{"holder":"…","issuer":"did:ethr:development:0x03ad…","subject":"…","statusListContract":"eip155:31337:0xe7f1…","statusListIndex":2,"issuerAddress":"0xec87…"}}
```

### The trust layer switch

With `--no-trust`, the setup, the agents and the discovery are the same. What changes:

- the agents serve their cards unsigned, with the extension declared as optional. The DID stays in the card, so that discovery still works;
- the servers let every request through to their agent;
- the clients fetch the cards from the URLs in their index and verify nothing;
- the requests are plain A2A.

Booking then asks all four providers and picks the cheapest offers, Airline B at €210 and Hotel B at €95, for a total of €305. The event log has no `Agent Card`, `presentation` or `signed request` check.

### Tests

`npm test` runs three files with Node's test runner. `scenario.test.ts` and `baseline.test.ts` start their own chain and agent processes, on their own ports.

- **Agent Card signature and binding:** every agent's card verifies from its DID, signed with `#controllerKey` and bound both ways.
- **A tampered Agent Card is rejected:** a card with another endpoint or another skill fails its signature, and Airline B's card presented as ITA's is not bound to ITA's DID.
- **The scenario:** ITA and Grand Hotel are accepted, Airline B is rejected with `revoked credential` and Hotel B with `untrusted issuer`. The itinerary is ITA €240 plus Grand Hotel €120, total €360. Only Booking, ITA and Grand Hotel receive signed requests.
- **A replayed presentation is rejected** with `challenge mismatch`, and a replayed task request with `nonce already used`.
- **Requests without the extension, without a signed request or over a nonce the agent never issued are refused** before the agent runs.
- **The trust layer switch:** without it the cards are unsigned, nothing is checked, Booking picks Airline B and Hotel B (€305), and the log counts two false accepts. A client with the trust layer refuses the unsigned cards.
- The rule-based model, the validation of the model's arguments, the catalogues, and the demo stopping with a clear message when the API key is missing.

The library has its own unit tests in [`tests/`](../../tests/) at the repository root, for each module.

## Deviations

The specification above was written before the implementation. Where they differ, the implementation follows the library.

1. **DIDs.** `did:ethr:development:0x<compressed public key>` on a local Hardhat chain, created at every run, instead of `did:example:…`. The demo prints them. Alice has no DID yet, and the Assistant's DID is controlled by its own key, not by Alice: D0 comes with milestone 2.
2. **Signatures.** ES256K, with the secp256k1 keys of did:ethr, instead of ES256: for Agent Cards, presentations, credentials and task requests. The key is `#controllerKey`, the name ethr-did-resolver gives it, instead of `#key-1`.
3. **Credentials.** The library issues W3C VC Data Model 1.1 credentials as JWTs (`@context` `https://www.w3.org/2018/credentials/v1`), not VC 2.0. The JWT carries the issuance and expiration dates as `nbf` and `exp`, which Veramo maps to `issuanceDate` and `expirationDate`, instead of `validFrom` and `validUntil`. The credentials are issued at setup time and are valid for one year.
4. **Status entries.** `EthereumStatusListEntry`, with `statusListContract: "eip155:<chain id>:<address>"`, instead of `BitstringStatusListEntry` with a `statusListCredential` URL. The bit is read from the `StatusList` contract, in the list of the address that controls the issuer's DID. Each issuer allocates its indexes from 1, so Grand Hotel's index is 1, not 1207.
5. **Trust.** Each verifier accepts credentials only from a fixed list of trusted issuers ([Trust policies](#trust-policies)): no National Tourism Authority, no endorsements, no trust paths or scores, no task-completion credentials. As a result Booking trusts the Regional Hotel Registry directly, and Hotel B is rejected with `untrusted issuer` instead of "no trust path". The lists do not depend on the skill: Booking would accept a `hotel-booking` credential issued by the Civil Aviation Authority.
6. **Callers are authenticated, not yet verified.** A server checks the caller's signature over its nonce, which proves the caller's DID, but not the caller's credentials. That is the mutual verification of milestone 2, so the trusted issuers of ITA and Grand Hotel are configured but not used yet.
7. **Challenge.** The challenge, the presentation with the server's nonce and the signed task request are carried in the metadata of A2A messages, under the extension URI. The extension is activated with the `X-A2A-Extensions` header. The server answers the challenge with an A2A `Message`, without running its agent.
8. **Signed task request.** The task request is a JWS whose claims cover the A2A message id and a digest of the message parts. Responses are not signed, and there are no receipts or logged events A1 to A5 and B1 to B10: milestone 3.
9. **Execution.** The providers answer searches with offers instead of booking. There is no PNR `ABC123` and no reservation `GH-7781`. Booking picks the cheapest offer of each kind among the accepted providers, ITA €240 and Grand Hotel €120, for the README's €360, and checks the total against the €500 budget. The budgets of D1, D2a and D2b come with milestone 2.
10. **Discovery.** Each client builds its own local index from the registry's events. The Assistant builds it during the setup, Booking on its first task. The index maps skills to the DIDs named by the cards. Since it is untrusted, the clients resolve each DID again and verify the card.
11. **Agent Card.** Besides the fields of the specification, the card has those of A2A 0.3.0 generated by ADK, such as `protocolVersion`, `url` and `preferredTransport`. Its signature is a JWS with a detached payload, as in the A2A specification. A card also has to be signed by the DID it names, on top of the two-way binding.
12. **Phases in the event log.** The server-side check of the Assistant's signed request is recorded under `phase 1`, the phase of the challenge, although the specification places the request T1 in phase 2.
13. **Dates.** The scenario's "today", Monday 2 November 2026, is only used to read the dates of Alice's request: "12–13 November" means 2026. Signatures, credentials and nonces use the real clock.

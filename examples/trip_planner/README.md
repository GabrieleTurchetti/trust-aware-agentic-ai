# Trip Planner: the complete trust-aware A2A example

Alice asks her AI Assistant: *"London, 12–14 December 2026: a refundable flight up to €350, a hotel up to €450 (non-refundable is fine) and a refundable walking tour up to €80; tell me the total in pounds."*

The assistant finds seven A2A agents and verifies every one. Alice approves its plan, and it books three of them. It leaves a signed log of the task, anchored on a local chain. After the trip a third party audits the hotel booking: from the evidence alone, it verifies what the hotel confirmed and that Alice had authorized it.

The trip shows the four layers of the architecture at work:

| Layer | In this trip |
|---|---|
| Authentication (SSI) | Every agent signs its card with the key of its DID, and presents its credential over a fresh nonce. Flight Agent B is rejected: its credential was revoked. |
| Trust in issuers (Web of Trust) | The assistant scores whoever issued each credential. No anchor leads to the issuer of Hotel Agent B, which is rejected. Hotel Agent C scores enough to quote, not to be booked. |
| Authorization (delegations) | Alice signs a mandate with one root per part of the trip, then approves the plan. Each agent verifies the chain from Alice to itself before it books. |
| Audit (the signed, anchored log) | Every message is signed and logged. The agents co-sign the root of the log, and the assistant anchors it. The auditor verifies the evidence of the hotel booking against that root. |

Everything runs offline and deterministically: by default a rule-based stand-in plays the language model. The design rule throughout is **the model reads the context, the rule decides**:

- The model extracts the facts of the trip from Alice's words, and chooses among the agents and offers the code allows.
- Deterministic code computes the levels of risk, the bars, the scores and every security decision: identity, credentials, trust, delegations, signatures, budgets.
- Nothing that can loosen security comes from natural language. Alice may lower a level of risk only in her wallet, after a warning she confirms.

The extension it uses is specified in [`spec/ssi-trust/v1/SPEC.md`](../../spec/ssi-trust/v1/SPEC.md).

> **The keys of this example are public.** Every actor's key is a Hardhat development account, derived from Hardhat's public mnemonic (`test test … junk`): anybody can derive them. They must never be used outside the local chain, and the code refuses them on any chain whose id is not 31337.

## How to run

Requirements: Node.js 26 (see [`.nvmrc`](../../.nvmrc) at the repository root; any Node ≥ 22.12 should work). Everything else is installed by npm, including Hardhat, ADK and the A2A SDK.

```bash
npm install          # at the repository root: the library and its dependencies
cd examples/trip_planner
npm install          # this example, which links the library from the repository root
```

In one terminal, start the local chain and leave it running:

```bash
npm run trip:chain
```

In another:

```bash
npm run trip:setup               # contracts, identities, credentials, endorsements, a revocation
npm run trip:run                 # the trip: Alice confirms her mandate, then approves the plan, in the terminal
npm run trip:audit               # a third party verifies the evidence of the hotel booking, then a tampered copy
npm run trip:baseline            # the same trip without the trust layer
npm run trip:attacks             # seven attacks, each blocked (on a temporary chain)
npm run trip:eval                # the evaluation report (on a temporary chain)
```

| Command | What it does |
|---|---|
| `trip:chain` | A Hardhat node on port 8570, until you stop it. |
| `trip:setup` | Deploys fresh contracts (the ERC-1056 registry, StatusList, TaskAnchor). Creates the world in `data/`:<br>• the DIDs, the same at every run, and the agents' Agent Card services;<br>• the skill credentials;<br>• the endorsements on the issuers' web;<br>• the revocation of Flight Agent B's credential. |
| `trip:run` | The trip with the trust layer. Options:<br>• `--yes` signs the mandate and approves the plan without asking;<br>• `--level hotel=medium` changes a level before Alice signs (with `--yes`, a lowering's warning is confirmed);<br>• `--request "<text>"` makes another request;<br>• `--answer hotel.cap=450` answers a question of the assistant;<br>• `--llm gemini` uses Gemini;<br>• `--standalone` runs on a temporary chain and world. |
| `trip:baseline` | The same agents and assistant without the trust layer: it books the cheapest offers, those of Flight Agent B and Hotel Agent B. |
| `trip:audit` | Builds the evidence of the hotel's confirmation from the assistant's log of the last trip that booked the Hotel Reservation Agent, and writes it to `data/audits/`. An auditor verifies the file, then a copy with one tampered leaf. `--task <id>` picks a trip. |
| `trip:attacks` | Seven attacks, each blocked and appended to `events/attacks-*.jsonl`. |
| `trip:eval` | Writes `reports/eval-<time>.json` and `.csv`. `--runs <n>` trips with and without the trust layer (default 3). |
| `trip:wallet` | Alice's wallet:<br>• `sign --request <file> [--yes] [--level <part>=<level>]…`<br>• `approve --request <file> [--yes]`<br>• `list`<br>• `revoke <mandate id, or the hash of one of its roots or approvals>`<br>`trip:run` runs it for you. |

`trip:attacks` and `trip:eval` start a temporary chain and world of their own (ports 8577 and 8576), since they revoke an endorsement; they never touch the world of `trip:setup`.

### With Gemini

```bash
cp .env.example .env             # then put your Gemini API key in GOOGLE_API_KEY
npm run trip:run -- --llm gemini
```

`.env` is ignored by git. Gemini then plays both models: the isolated extraction of the facts of Alice's mandate, and the assistant that drives the planner. The checks do not change.

## The scenario

### Actors

| Actor | Role |
|---|---|
| Alice | The principal. Her wallet is a process of its own that holds her key: there she signs her mandate (D0) and approves the plan (D0′). |
| AI Assistant | The A2A client: verifies the agents, proposes the plan, delegates, books, keeps the task log, anchors it. |
| Flight Booking Agent, Hotel Reservation Agent, Local Tours Agent | Book under a delegation (`flight.book`, `hotel.reserve`, `tour.book`). |
| Currency Conversion Agent | Quotes only: no delegation, no spending. |
| Flight Agent B, Hotel Agent B, Hotel Agent C | Cheaper rivals, which discovery finds too. |
| Ten issuers | Issue the agents' skill credentials and endorse each other. |
| An auditor | Any third party. It holds no key and has no DID of its own. |

### The Web of Trust

The assistant's anchors:

- the Civil Aviation Authority, for flights;
- the National Tourism Agency (NTA), for hotels and tours;
- the Central Bank, for currency conversion.

| Endorser | Endorsed | Scope | Weight |
|---|---|---|---|
| NTA | Hotel Registry | hotel-booking | 0.9 |
| Hotel Registry | City Hotels Guild | hotel-booking | 0.7 |
| NTA | Guides Association | tour-booking | 0.9 |
| Guides Association | Tourism Board | tour-booking | 0.8 |
| NTA | Tourism Board | tour-booking | 0.6 |
| Central Bank | Financial Authority | currency-conversion | 0.95 |
| Acme Certifications | StayCheck | hotel-booking | 1.0 |
| StayCheck | Acme Certifications | hotel-booking | 1.0 |

The scores the assistant computes:

- the anchors: 1;
- Hotel Registry: 0.90;
- Guides Association: 0.90;
- Financial Authority: 0.95;
- Tourism Board: 0.888, from two independent paths, 1 − (1 − 0.6)(1 − 0.9 × 0.8);
- City Hotels Guild: 0.63;
- Acme Certifications and StayCheck: 0, since no anchor reaches them.

### Levels of risk and bars

The bar an agent must reach depends on what it is asked to do. A quote, which spends nothing, has the bar 0.5. A booking has a level of risk, which the rule of the library ([`src/risk.ts`](../../src/risk.ts)) computes from the facts Alice confirmed:

| Fact | Points |
|---|---|
| the cap, the most the booking may cost: up to €100 | 0 |
| up to €500 | 1 |
| above €500 | 2 |
| it may be non-refundable | +1 |
| last-minute, or for another person | +1 |

0 points is low risk, 1 medium and 2 or more high, with the bars 0.6, 0.7 and 0.8. When one agent takes several bookings, each is assessed on the sum of their caps. For Alice's trip:

| Part | Facts | Level | Bar |
|---|---|---|---|
| flight | up to €350, refundable | medium (1 point) | 0.7 |
| hotel | up to €450, may be non-refundable | high (2 points) | 0.8 |
| tour | up to €80, refundable | low (0 points) | 0.6 |
| currency | a quote | | 0.5 |

Alice may raise a level freely, or lower one after a warning. A lowering holds only for the level she confirmed it for.

### The decisions

| Agent | Credential from | Score | Decision |
|---|---|---|---|
| Flight Booking Agent | Civil Aviation Authority | 1 | accepted |
| Hotel Reservation Agent | Hotel Registry | 0.9 | accepted |
| Local Tours Agent | Tourism Board | 0.888 | accepted |
| Currency Conversion Agent | Financial Authority | 0.95 | accepted (a quote: bar 0.5) |
| Flight Agent B | Civil Aviation Authority, revoked | | rejected before scoring: revoked credential |
| Hotel Agent B | Acme Certifications | 0 | rejected: no trust path |
| Hotel Agent C | City Hotels Guild | 0.63 | may quote (0.5), may not be booked (0.8, the bar of the hotel) |

### Delegations

- **D0**, Alice → AI Assistant, 7 days. There is one root per part of the trip (flight, hotel, tour and the currency quote), all signed at once when Alice confirms her mandate.
  - Each root carries its action and its constraints: traveller Alice, London, its days, its cap as `maxAmount`, and `refundable: true` for the flight and the tour.
  - Its signed terms hold the part, whether the trip needs it, and its level of risk with the facts and the points.
  - The roots share one entry of Alice's status list, so one transaction revokes the whole mandate.
- **D0′**, Alice → AI Assistant: her approval of one booking of the plan. The assistant asks for it when a booking is high risk, or when its agent qualifies only because Alice lowered a level; the plan says why.
  - Each approval narrows the root of its part to the booking: the offer's price as `maxAmount` and the offer's days. It pins the offer (`offerId`) and the agent (`agent`).
  - It names the root it narrows (`terms.narrows`) and shares that root's expiry and status entry: revoking the mandate revokes it.
  - The agent books it once.
- **D1**, AI Assistant → each agent that books, one hour, bound to the task.
  - It narrows Alice's approval of the booking (or the root of its part when the plan needed no approval), with the price as its budget.
  - The agent checks the chain under its published schema, then reserves the amount.
  - The assistant logs it with the agent's signed card, whose rules it narrows the root under: an audit needs both.

### Prices

The offers, signed by the agents:

| Part | Offers |
|---|---|
| flight | Flight Booking Agent €320; Flight Agent B €240 |
| hotel, two nights | Hotel Reservation Agent €390, non-refundable; Hotel Agent B €300; Hotel Agent C €340 |
| walking tour | Local Tours Agent €60 |

- With the trust layer the trip costs €770 (£662.20).
- The baseline books the rivals, for €600.

### What `trip:run` shows

1. **The isolated extraction.** A separate model, which sees only Alice's message, proposes the facts. The code checks each one and asks Alice about anything missing or invalid. What the model left out takes the strict default: refundable, and needed by the trip.
2. **The mandate.** Alice's wallet shows the mandate as sentences, each booking with its level of risk, and signs the roots. In the terminal, `details` shows the points, the bars and the constraints, and `hotel medium` changes a level. The assistant verifies the roots and logs them.
3. **Discovery.** The index of DIDs is built from the registry events.
4. **The candidates.** For each service and each candidate:
   - its card and its presentation;
   - its credential's issuer, and the score with the paths that make it;
   - the bar and the decision.

   Each decision is a signed leaf of the task log. The agents that score at least 0.5 are asked for a signed offer.
5. **The plan.** The model proposes one offer per part. The code checks each one: an agent that may be booked, in the city, within the cap, refundable where Alice wants it so. The hotel is high risk, so Alice approves the plan in her wallet, which signs one approval (D0′) per booking. The assistant verifies the approvals and logs them.
6. **The bookings**, refundable first. Each one shows:
   - the D1;
   - the agent's own check of the chain Alice → AI Assistant → agent and of the request;
   - its reservation of the amount;
   - its signed confirmation.

   If a booking the trip needs fails, the refundable bookings already made are cancelled. If Alice declines the plan, nothing is booked.
7. **The quote.** The currency agent converts the total.
8. **The log.** Each agent signs the root of its conversation, which equals the assistant's copy. Then come the task tree, the agents' co-signatures of its root and the anchor transaction. An agent co-signs only once it has checked that its whole conversation is in the tree.

### The audit

After the trip, a third party checks the booking of the hotel. From its log, the assistant builds the evidence and writes it to a file:

- the hotel's signed confirmation, with its payload and salt;
- the hotel's DID document at the block of the anchor;
- the inclusion proof from the confirmation to the anchored root;
- the hotel's co-signature of that root;
- the booking request the confirmation answers;
- the delegations the request was made under: Alice's approval of the hotel (D0′) and the assistant's D1, with the root of her mandate that the approval narrows (D0);
- the hotel's signed Agent Card, with the rule that narrows each constraint.

The auditor is the library's command [`verify-evidence`](../../scripts/verify-evidence.ts), in a process of its own. It gets the file, the endpoint of the chain and the address of the TaskAnchor contract, and nothing else. It reads the root from the chain and makes 12 checks: the signatures, the inclusion proof, the delegation chain from Alice to the hotel, and that the approval narrows her mandate. It reports what it verified and what failed. It does not judge, and it publishes nothing.

Then someone tampers with one leaf: they raise the price in the confirmation from €390 to €520, and in the leaf the hash that commits to it. Two checks fail. The signature does, because only the hotel could sign the leaf again, and so does the inclusion proof, because none leads from the new leaf to the anchored root.

**What the evidence reveals.** The request and the confirmation, the delegations behind them, and the hotel's public card. The flight, the tour and the rest of the task appear only as hashes. The auditor also sees Alice's root for the hotel, with her cap of €450 and the facts of the risk, which the hotel itself was never shown.

**What follows from it.** Nothing on its own. If the hotel charged more than the €390 it confirmed, the evidence would prove the confirmation, but the hotel's score would not change. The hotel stays trusted until the Hotel Registry revokes its credential, or until the NTA revokes its endorsement of the Hotel Registry. Rulings by an arbiter are [future work](../../README.md#future-work).

### The attacks

| # | Attack | Blocked by |
|---|---|---|
| 1 | Mallory re-signs the hotel's card, then presents the hotel's credential as her own | the card's signature; the credential's subject |
| 2 | Flight Agent B presents its revoked credential | the status bit, read on-chain |
| 3 | Acme Certifications and StayCheck endorse each other | no path from an anchor |
| 4 | The Guides Association endorses a rogue issuer at 1.0; then the NTA revokes its endorsement of the Guides Association | the rogue scores at most 0.90, then 0 |
| 5 | A captured booking is sent again | the single-use nonce |
| 6 | A model taken over by a prompt injection books before Alice approves a plan, then proposes plans with Hotel Agent C, a hotel in Paris, €520 for the hotel and Hotel Agent B | the planner's checks: 5 of 5 refused |
| 7 | The hotel denies its confirmation | the evidence verifies against the chain |

## Layout

| Path | Content |
|---|---|
| [`world/`](world/) | The cast (who is who, which Hardhat account), the actions and their schemas, the deployment file, the actors' databases |
| [`issuers/`](issuers/) | `trip:setup`, and the issuers' web, which serves the lists of endorsements |
| [`agents/`](agents/) | The seven agents, their catalogue, their servers (with the bookings each one keeps) and the launcher |
| [`assistant/`](assistant/) | The extraction, the trust policy, the delegations, the check of Alice's approvals, the planner (every check), the ADK assistant and its models |
| [`wallet/`](wallet/) | Alice's wallet: the mandate and the approval of a plan |
| [`scenarios/`](scenarios/) | The chain, the trip, the baseline, the audit, the attacks, the evaluation, the narrative |
| [`tests/`](tests/) | The tests of every part |

What the commands write, all ignored by git:

- `data/`:
  - the deployment, and the actors' databases and status lists;
  - the agents' task logs, spending ledgers and bookings, and the assistant's task log;
  - the files exchanged with the wallet (`runs/`), and the evidence of the audits (`audits/`);
  - the issuers' web;
- `events/`: the attacks;
- `reports/`: the evaluation.

## Tests

```bash
npm test
```

Each test file that needs a chain starts its own chain and world. The files cover:

- the setup, and the Web of Trust with the exact scores;
- the extraction;
- the wallet (mandates and plan approvals), and the agents' bookings;
- the whole trip (with an optional part left out, a declined plan and a failed booking) and the baseline;
- the audit of the hotel booking, and of a tampered copy;
- the evaluation with the attacks.

Ports:

- chains: the demo 8570; the tests 8571 to 8575 and 8578; `trip:eval` 8576; `trip:attacks` 8577; `--standalone` 8579;
- the demo's agents 9401 to 9407, and its issuers' web 9409;
- the tests' agents 9411 and up.

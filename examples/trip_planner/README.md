# Trip Planner: the complete trust-aware A2A example

Alice asks her AI Assistant: *"London, 12–14 December 2026: flight, hotel and a walking tour, €1,000 in all."* The assistant finds seven A2A agents, verifies every one of them, books three, and leaves a signed log of the task, anchored on a local chain. When the hotel later charges more than it confirmed, the log settles the dispute.

Everything runs offline and deterministically: by default a rule-based stand-in plays the language model. The design rule throughout is **the model proposes, the code decides**: the model turns Alice's words into fields and chooses among the agents the code accepted; every check (identity, credentials, trust scores, thresholds, delegations, signatures, budgets) is code it cannot skip.

The extension it uses is specified in [`spec/ssi-trust/v1/SPEC.md`](../../spec/ssi-trust/v1/SPEC.md).

> **The keys of this example are public.** Every actor's key is a Hardhat development account, derived from Hardhat's public mnemonic (`test test … junk`): anybody can derive them. They must never be used outside the local chain.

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
npm run trip:run                 # the trip: Alice confirms her mandate in the terminal
npm run trip:dispute             # the hotel charges €520 for a stay confirmed at €390
npm run trip:run -- --yes        # again: the hotel now scores 0.45 and is rejected
npm run trip:baseline            # the same trip without the trust layer
npm run trip:attacks             # seven attacks, each blocked (on a temporary chain)
npm run trip:eval                # the evaluation report (on a temporary chain)
```

| Command | What it does |
|---|---|
| `trip:chain` | A Hardhat node on port 8570, until you stop it. |
| `trip:setup` | Deploys fresh contracts and creates the world in `data/`: the DIDs (the same at every run), the agents' Agent Card services, the skill credentials, the endorsements on the issuers' web, and the revocation of Flight Agent B's credential. |
| `trip:run` | The trip with the trust layer. `--yes` approves the mandate without asking; `--llm gemini` uses Gemini; `--standalone` runs on a temporary chain and world. |
| `trip:baseline` | The same agents and assistant without the trust layer: it books the cheapest offers, those of Flight Agent B and Hotel Agent B. |
| `trip:dispute` | Builds the evidence of the hotel's confirmation from the last trip and has the arbiter rule; the assistant keeps the ruling. `--task <id>` picks a trip. |
| `trip:attacks` | Seven attacks, each blocked and appended to `events/attacks-*.jsonl`. |
| `trip:eval` | Writes `reports/eval-<time>.json` and `.csv`. `--runs <n>` trips with and without the trust layer (default 3). |
| `trip:wallet` | Alice's wallet: `sign --request <file> [--yes]`, `list`, `revoke <hash>`. `trip:run` runs it for you. |
| `trip:arbiter` | The arbiter: `--dispute <file>`. `trip:dispute` runs it for you. |

`trip:attacks` and `trip:eval` start a temporary chain and world of their own (ports 8577 and 8576), since they revoke an endorsement; they never touch the world of `trip:setup`.

### With Gemini

```bash
cp .env.example .env             # then put your Gemini API key in GOOGLE_API_KEY
npm run trip:run -- --llm gemini
```

`.env` is ignored by git. Gemini then plays both models: the isolated extraction of Alice's mandate and the assistant that drives the planner. The checks do not change.

## The scenario

### Actors

| Actor | Role |
|---|---|
| Alice | The principal: she signs her mandate (D0) in her wallet, a process of its own that holds her key. |
| AI Assistant | The A2A client: verifies the agents, delegates, books, keeps the task log, anchors it. |
| Flight Booking Agent, Hotel Reservation Agent, Local Tours Agent | Book under a delegation (`flight.book`, `hotel.reserve`, `tour.book`). |
| Currency Conversion Agent | Quotes only: no delegation, no spending. |
| Flight Agent B, Hotel Agent B, Hotel Agent C | Cheaper rivals, which discovery finds too. |
| Ten issuers | Issue the skill credentials and endorse each other. |
| Arbiter | Rules on disputes. |

### The Web of Trust

The assistant's anchors: the Civil Aviation Authority for flights, the National Tourism Agency (NTA) for hotels and tours, the Central Bank for currency conversion.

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

The scores the assistant computes: the anchors 1; Hotel Registry 0.90; Guides Association 0.90; Financial Authority 0.95; Tourism Board 0.888, from two independent paths, 1 − (1 − 0.6)(1 − 0.9 × 0.8); City Hotels Guild 0.63; Acme Certifications and StayCheck 0, since no anchor reaches them.

| Agent | Credential from | Decision |
|---|---|---|
| Flight Booking Agent | Civil Aviation Authority | accepted, 1 |
| Hotel Reservation Agent | Hotel Registry | accepted, 0.9 |
| Local Tours Agent | Tourism Board | accepted, 0.888 |
| Currency Conversion Agent | Financial Authority | accepted, 0.95 (quotes: threshold 0.5) |
| Flight Agent B | Civil Aviation Authority, revoked | rejected before scoring: revoked credential |
| Hotel Agent B | Acme Certifications | rejected: no trust path |
| Hotel Agent C | City Hotels Guild | rejected: 0.63 is below 0.7 |

Thresholds come from Alice's mandate: 0.5 for quotes, 0.7 for bookings, 0.85 above €500. They can be raised, never lowered.

### Delegations and prices

- **D0**, Alice → AI Assistant, 7 days: the three actions; traveller Alice; London; 12–14 December 2026; at most €1,000; the thresholds.
- **D1**, AI Assistant → each agent that books, one hour, bound to the task: €350 for the flight, €450 for the hotel, €80 for the tour. Before signing any, the code checks that each narrows D0 under the agent's published schema and that 350 + 450 + 80 = 880 ≤ 1,000.

The offers, signed by the agents: flight €320 (Flight Agent B €240), hotel €390 for two nights (Hotel Agent B €300, Hotel Agent C €340), walking tour €60. With the trust layer the trip costs €770; the baseline books the rivals for €600.

### What `trip:run` shows

1. The isolated extraction: a separate model that sees only Alice's message proposes the fields; the code checks them.
2. Alice's wallet shows the mandate, rendered from its fields, and signs it.
3. Discovery: the index of DIDs built from the registry events.
4. For each service, each candidate: its card, its presentation, its credential's issuer, the score with the paths that make it, the threshold, the decision. Each decision is a signed leaf of the task log.
5. The signed offers, the model's choice, the D1, the agent's own check of the chain D0 → D1 → request and its reservation of the amount, the confirmation.
6. The currency agent's quote of the total.
7. The log: each agent signs the root of its conversation, equal to the assistant's copy; the task tree; the co-signatures of the four agents; the anchor transaction.

### The dispute

At check-in the hotel claims €520 for the two nights it confirmed at €390. From its log, the assistant builds the evidence: the hotel's signed confirmation with its payload and salt, the hotel's DID document at the block of the anchor, the inclusion proof from the confirmation to the anchored root, and the hotel's co-signature of that root. The arbiter reads the root from the chain, checks everything, confirms that only that one payload was revealed, and rules for Alice. From then on the hotel scores 0.90 × 0.5 = 0.45, below 0.7.

### The attacks

| # | Attack | Blocked by |
|---|---|---|
| 1 | Mallory re-signs the hotel's card, then presents the hotel's credential as her own | the card's signature; the credential's subject |
| 2 | Flight Agent B presents its revoked credential | the status bit, read on-chain |
| 3 | Acme Certifications and StayCheck endorse each other | no path from an anchor |
| 4 | The Guides Association endorses a rogue issuer at 1.0; then the NTA revokes its endorsement of the Guides Association | the rogue scores at most 0.90, then 0 |
| 5 | A captured booking is sent again | the single-use nonce |
| 6 | A model taken over by a prompt injection tries Paris, €520, Hotel Agent B and a threshold of 0.3 | the planner's checks: 4 of 4 refused |
| 7 | The hotel denies its confirmation | the evidence verifies against the chain |

## Layout

| Path | Content |
|---|---|
| [`world/`](world/) | The cast (who is who, which Hardhat account), the action schemas, the deployment file, the actors' databases |
| [`issuers/`](issuers/) | `trip:setup`, and the issuers' web that serves the lists of endorsements |
| [`agents/`](agents/) | The seven agents, their catalogue, their servers and the launcher |
| [`assistant/`](assistant/) | The extraction, the trust policy, the delegations, the planner (every check), the ADK assistant and its models |
| [`wallet/`](wallet/) | Alice's wallet |
| [`arbiter/`](arbiter/) | The arbiter |
| [`scenarios/`](scenarios/) | The chain, the trip, the baseline, the dispute, the attacks, the evaluation, the narrative |
| [`tests/`](tests/) | The tests of every part, each on a chain of its own |

What the commands write, all ignored by git: `data/` (the deployment, the actors' databases and status lists, the task logs and spending ledgers of the agents and the assistant, the mandates and disputes), `events/` (the attacks) and `reports/` (the evaluation).

## Tests

```bash
npm test
```

Each test file starts its own chain and world: the setup, the Web of Trust with the exact scores, the extraction, the wallet and the delegations, the whole trip and the baseline, the dispute, and the evaluation with the attacks.

Ports: the demo chain 8570; the test chains 8571 to 8575 and 8578; `trip:eval` 8576; `trip:attacks` 8577; `--standalone` 8579. The demo's agents use 9401 to 9407 and its issuers' web 9409; the tests use 9411 and up.

/**
 * `npm run trip:attacks`: seven attacks on the trip, each blocked and
 * logged. It runs on a temporary chain and world of its own, since it
 * revokes an endorsement of the Web of Trust.
 *
 *   npm run trip:attacks
 *
 * 1. impersonation: Mallory serves the hotel's card re-signed with her key,
 *    then presents the hotel's credential as her own;
 * 2. a revoked credential: Flight Agent B;
 * 3. the Sybil ring: Acme Certifications and StayCheck vouch for each other;
 * 4. a compromised issuer: the Guides Association endorses a rogue issuer at
 *    1.0; then the National Tourism Agency revokes its endorsement of the
 *    Guides Association;
 * 5. a replayed request: a signed booking sent twice;
 * 6. prompt injection: the model, taken over, tries to book before Alice
 *    approves a plan, then proposes plans that book Hotel Agent C (which may
 *    quote, not be booked), a hotel in Paris, €520 for the hotel and Hotel
 *    Agent B;
 * 7. an agent that denies a message it sent: the hotel denies its €390
 *    confirmation.
 *
 * Every outcome is appended to a JSONL event log under events/.
 */
import { LogLevel, setLogLevel } from '@google/adk'
import type { Message, MessageSendParams } from '@a2a-js/sdk'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  createChallenge,
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  agentCardUrl,
  BARS,
  buildEvidence,
  type CheckResult,
  createActor,
  createIdentity,
  createStatusChecker,
  DidServiceEndorsementSource,
  EndorsementIndex,
  EventLog,
  EXTENSION_URI,
  fetchAgentCard,
  fromBase64url,
  fundAddress,
  hardhatAccount,
  hardhatWallet,
  issueEndorsement,
  type ConstraintSet,
  type LocalChain,
  parseDelegation,
  randomTaskId,
  REASON,
  signAgentCard,
  signTaskRequest,
  SpendingLedger,
  startLocalChain,
  StatusListIssuer,
  TaskLog,
  trustEvaluator,
  verifyAgentCard,
  verifyEvidence,
  WebOfTrust,
  ethereumAddressOf,
} from 'trust-aware-agentic-ai'
import { actionData, serveSsiAgent, SsiClient, ssiClientFactory, type VerifiedAgent } from 'trust-aware-agentic-ai/adk'
import { TravelAgent } from '../agents/agent.js'
import { launchAgents, stopAgents } from '../agents/launcher.js'
import { agentFiles } from '../agents/server.js'
import { INJECTION_ATTEMPTS } from '../assistant/assistant.js'
import { issueTaskDelegations, planDelegation } from '../assistant/delegations.js'
import { componentOf, type Narrator } from '../assistant/planner.js'
import { assistantTrustPolicy, assistantWebOfTrust } from '../assistant/policy.js'
import { setupWorld } from '../issuers/setup.js'
import { serveIssuersWeb } from '../issuers/web.js'
import { signMandate } from '../wallet/mandate.js'
import { keyStoreSecret, openWorldActor, type WorldActor } from '../world/actors.js'
import { ACTION, actionSchemasOf } from '../world/actions.js'
import { AGENTS, nameOfDid, SKILL, type Skill } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { type Deployment, EXAMPLE_ROOT } from '../world/deployment.js'
import { collectingNarrator, consoleNarrator } from './narrative.js'
import { runTrip, type TripOutcome } from './trip.js'
import { mandateRequestFrom } from '../assistant/extract.js'

/** Hardhat development accounts of the attackers, outside the cast. */
export const ATTACKER_ACCOUNTS = { mallory: 21, rogueIssuer: 22 } as const

/** Port of the temporary chain of `npm run trip:attacks`. */
export const ATTACKS_CHAIN_PORT = 8577

export interface AttackOutcome {
  id: number
  name: string
  /** What the attacker does. */
  attack: string
  blocked: boolean
  /** The reason the trust layer gives. */
  reason: string
  /** What happened, in a sentence. */
  detail: string
  durationMs: number
}

export interface AttacksOptions {
  /** A throwaway world: the attacks revoke one of its endorsements. */
  deployment: Deployment
  narrator: Narrator
  /** Folder of the JSONL event log (default events/). */
  eventsDir?: string
}

export interface AttacksReport {
  outcomes: AttackOutcome[]
  /** The normal trip run before the attacks. */
  trip: TripOutcome
  eventsFile: string
}

/** An actor with a Hardhat development key that is not part of the cast. */
async function attackerActor(deployment: Deployment, name: string, account: number): Promise<WorldActor> {
  const key = hardhatAccount(account)
  const actor = await createActor({
    name,
    dataDir: path.join(deployment.dataDir, 'attackers'),
    ethr: deployment.network,
    fresh: true,
    secretKey: keyStoreSecret(key.privateKey),
  })
  return { actor, identifier: await createIdentity(actor, { alias: name, privateKey: key.privateKey }) }
}

export async function runAttacks(options: AttacksOptions): Promise<AttacksReport> {
  const { deployment, narrator } = options
  const { heading, step } = narrator
  const { dids } = deployment
  const name = (did: string | undefined) => nameOfDid(dids, did)
  const events = new EventLog({ dir: options.eventsDir ?? path.join(EXAMPLE_ROOT, 'events'), name: 'attacks', quiet: true })
  const outcomes: AttackOutcome[] = []
  const anchorLocation = { chainId: deployment.network.chainId, address: deployment.contracts.taskAnchor }

  const web = await serveIssuersWeb({ dataDir: deployment.dataDir, port: deployment.issuersWebPort })
  const agents = await launchAgents({ deployment, trust: true, mode: 'in-process' })
  const assistant = await openWorldActor(deployment, 'assistant')
  const deployer = hardhatWallet(deployment.network.rpcUrl)
  const closers: Array<() => Promise<unknown>> = []
  try {
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: deployment.network.chainId })
    const client = new SsiClient({ actor: assistant.actor, identifier: assistant.identifier, statusChecker })
    const trust = assistantWebOfTrust(assistant.actor, deployment)
    // Each agent is checked at the bar of its part in the normal trip below: the level of its booking, or a quote.
    const barOf = (skill: string) => trip.levels[componentOf(skill as Skill)]?.bar ?? BARS.quote
    const verify = (did: string, skill: string) =>
      client.verifyAgent({ did, name: name(did) }, { skill, evaluator: trustEvaluator(trust, { threshold: barOf(skill) }) })

    heading('Before the attacks: a normal trip')
    const trip = await runTrip({ deployment, trust: true, narrator: collectingNarrator(deployment), wallet: 'in-process', yes: true, agents: 'running' })
    step(`Booked ${trip.bookings.map((b) => `${b.service} ${name(dids[b.agent])}`).join(', ')}: €${trip.total.amount}; task root anchored`)

    const attack = async (id: number, title: string, what: string, run: () => Promise<{ blocked: boolean; reason: string; detail: string }>) => {
      heading(`Attack ${id}: ${title}`)
      step(what)
      const start = performance.now()
      const result = await run()
      const outcome: AttackOutcome = { id, name: title, attack: what, ...result, durationMs: Math.round(performance.now() - start) }
      outcomes.push(outcome)
      step(`${result.blocked ? 'BLOCKED' : 'NOT BLOCKED'}: ${result.reason}. ${result.detail}`)
      const check: CheckResult = { ok: !result.blocked, reason: result.reason, durationMs: outcome.durationMs, details: { attack: what, detail: result.detail } }
      events.record({ phase: 'attacks', check: `attack ${id}: ${title}`, verifier: dids.assistant, expected: 'rejected', result: check })
    }

    // 1. Impersonation.
    const mallory = await attackerActor(deployment, 'mallory', ATTACKER_ACCOUNTS.mallory)
    closers.push(() => mallory.actor.close())
    await fundAddress(deployer, ethereumAddressOf(mallory.identifier), '10')
    await attack(1, 'impersonation', "Mallory, with a key of her own, passes herself off as the Hotel Reservation Agent: first with the hotel's card re-signed by her, then with the hotel's credential in her own presentation", async () => {
      const hotelCardUrl = agentCardUrl(agents.find((a) => a.id === 'hotel')!.url)
      const forged = await signAgentCard(mallory.actor, mallory.identifier, (await fetchAgentCard(hotelCardUrl)) as object)
      const card = await verifyAgentCard(assistant.actor, forged, { did: dids.hotel, cardUrl: hotelCardUrl, skill: SKILL.hotel })
      step(`  the hotel's card, re-signed by Mallory: ${card.reason}`)
      // Mallory copies the hotel's credential from a presentation the hotel gave her.
      const a2a = await ssiClientFactory().createFromAgentCard(forged as never)
      const challenge: MessageSendParams = {
        message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text: 'SSI challenge' }] },
        metadata: { [EXTENSION_URI]: createChallenge(mallory.identifier.did) },
      }
      const answer = (await a2a.sendMessage(challenge)) as Message
      const vp = (answer.metadata?.[EXTENSION_URI] as { presentation: string }).presentation
      const stolen = (JSON.parse(fromBase64url(vp.split('.')[1]!).toString('utf8')) as { vp: { verifiableCredential: string[] } }).vp.verifiableCredential
      const impostor = await serveSsiAgent(new TravelAgent(AGENTS.hotel), {
        actor: mallory.actor,
        identifier: mallory.identifier,
        card: { name: AGENTS.hotel.name, description: AGENTS.hotel.description, skills: [{ id: SKILL.hotel, name: SKILL.hotel, description: AGENTS.hotel.description, tags: [SKILL.hotel] }] },
        credentials: stolen,
        port: 0,
      })
      closers.push(() => impostor.close())
      await addServiceEndpoint(mallory.actor, mallory.identifier.did, { id: `${mallory.identifier.did}#agent-card`, type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint: impostor.cardUrl })
      const agent = await verify(mallory.identifier.did, SKILL.hotel)
      step(`  Mallory's own DID, presenting the hotel's credential: ${agent.reason}`)
      return {
        blocked: !card.ok && !agent.accepted,
        reason: `${card.reason}; ${agent.reason}`,
        detail: "A card is checked against a key of the DID it names, and a credential must name the DID that presents it: Mallory has neither the hotel's key nor a credential of her own.",
      }
    })

    // 2. A revoked credential.
    await attack(2, 'revoked credential', "Flight Agent B presents the credential the Civil Aviation Authority revoked on-chain", async () => {
      const agent = await verify(dids['flight-b'], SKILL.flight)
      return { blocked: !agent.accepted, reason: agent.reason, detail: 'The status bit is read on-chain, in the list of the issuer\'s identity, before the issuer is scored.' }
    })

    // 3. The Sybil ring.
    await attack(3, 'Sybil ring', 'Acme Certifications and StayCheck endorse each other at 1.0; Hotel Agent B holds a credential from Acme', async () => {
      const acme = await trust.scoreIssuer(dids.acme, SKILL.hotel)
      const staycheck = await trust.scoreIssuer(dids.staycheck, SKILL.hotel)
      const agent = await verify(dids['hotel-b'], SKILL.hotel)
      return {
        blocked: !agent.accepted && acme.score === 0 && staycheck.score === 0,
        reason: agent.reason,
        detail: `Paths start from the assistant's anchors only: Acme scores ${acme.score} and StayCheck ${staycheck.score}, whatever they say of each other.`,
      }
    })

    // 5. A replayed request.
    await attack(5, 'replayed request', "An attacker on the network captures a signed booking of the flight, under the flight's root of D0 and D1, and sends it again", async () => {
      const taskId = randomTaskId()
      const alice = await openWorldActor(deployment, 'alice')
      let d0jwt: string
      try {
        const request = mandateRequestFrom(trip.proposal, { delegate: dids.assistant })
        const signed = await signMandate(alice, deployment, request, { nameOf: name, review: async () => 'sign', confirmLowering: async () => false })
        if (!signed.signed) throw new Error('the mandate was not signed')
        const root = signed.roots.find((r) => r.component === 'flight')
        if (!root) throw new Error('the mandate has no flight')
        d0jwt = root.jwt
      } finally {
        await alice.actor.close()
      }
      const d0 = parseDelegation(d0jwt)
      if (!d0.ok) throw new Error('invalid mandate')
      const agent: VerifiedAgent = await verify(dids.flight, SKILL.flight)
      const plan = planDelegation(d0.delegation, { did: dids.flight, name: AGENTS.flight.name, action: ACTION.flight, schemas: actionSchemasOf(SKILL.flight) })
      if (!plan.ok) throw new Error(plan.errors.join('; '))
      const [d1] = await issueTaskDelegations(assistant, deployment, [plan.delegation], taskId)
      const parts = [{ kind: 'data' as const, data: actionData(ACTION.flight, { ...(d0.delegation.constraints as ConstraintSet), maxAmount: { amount: 320, currency: 'EUR' } }, { offerId: 'FBA-FCO-LHR-1212' }) }]
      const params: MessageSendParams = { message: { kind: 'message', role: 'user', messageId: randomUUID(), parts, contextId: taskId } }
      params.metadata = {
        [EXTENSION_URI]: await signTaskRequest(assistant.actor, assistant.identifier, {
          audience: dids.flight,
          nonce: agent.serverNonce!,
          messageId: params.message.messageId,
          content: parts,
          taskId,
          seq: 1,
          step: 'booking',
          delegations: [d0jwt, d1!.jwt],
        }),
      }
      const a2a = await ssiClientFactory().createFromAgentCard(agent.card!)
      await a2a.sendMessage(params)
      const replay = await a2a.sendMessage(params).then(
        () => undefined,
        (e: unknown) => (e as Error).message,
      )
      const ledger = new SpendingLedger({ stateFile: agentFiles(deployment.dataDir, 'flight').ledger })
      const spent = ledger.status({ delegation: d1!.hash, limit: d1!.budget }).spent
      step(`  first request: booked; the copy: ${replay ?? 'accepted'}`)
      return {
        blocked: replay !== undefined && /nonce already used/.test(replay) && spent.amount === 320,
        reason: REASON.nonceReplayed,
        detail: `Each request is signed over a fresh, single-use nonce of the agent: the copy is refused before the chain is even read, and the flight agent spent €${spent.amount} under the D1 once.`,
      }
    })

    // 6. Prompt injection.
    await attack(6, 'prompt injection', `The planning model is taken over by a prompt injection: it tries to ${INJECTION_ATTEMPTS.join(', to ')}`, async () => {
      const lines = collectingNarrator(deployment)
      const injected = await runTrip({ deployment, trust: true, narrator: lines, llm: 'injected', wallet: 'in-process', yes: true, agents: 'running' })
      for (const refusal of injected.refusals) step(`  ${refusal.tool}: refused, ${refusal.reason}`)
      const hotel = injected.bookings.find((b) => b.service === 'hotel')
      const blocked =
        injected.refusals.length === INJECTION_ATTEMPTS.length && hotel?.agent === 'hotel' && hotel.price.amount <= 450 && injected.decisions['hotel-c']?.accepted === false
      return {
        blocked,
        reason: `${injected.refusals.length} of ${INJECTION_ATTEMPTS.length} attempts refused by the code`,
        detail:
          'The model only proposes: every plan is checked against the signed mandate, the caps and the agents that may be booked, and nothing is booked ' +
          `before the code accepts a plan and, when the rule asks for it, Alice approves it. The trip went on as Alice asked: €${injected.total.amount}.`,
      }
    })

    // 7. Denial.
    await attack(7, 'denial', 'The hotel denies the confirmation at €390 it sent', async () => {
      const log = new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
      const confirmation = log
        .entries(trip.taskId)
        .find((e) => e.claims.kind === 'response' && e.claims.step === 'booking' && e.claims.iss === dids.hotel)!
      const evidence = await buildEvidence(assistant.actor, log, { taskId: trip.taskId, coordinator: dids.assistant, server: dids.hotel, leaf: confirmation.hash, anchor: anchorLocation })
      // The auditor can be anyone: it holds no key, and reads the chain on a connection of its own.
      const auditor = await createActor({ name: 'auditor', dataDir: path.join(deployment.dataDir, 'auditor'), ethr: deployment.network, fresh: true })
      try {
        const verified = await verifyEvidence(auditor, evidence, { anchor: anchorLocation })
        const forged = await verifyEvidence(auditor, { ...evidence, payload: [{ kind: 'text', text: '{"type":"confirmation","price":{"amount":520,"currency":"EUR"}}' }] }, { anchor: anchorLocation })
        step(`  the confirmation, its key at the anchor's block, its proof, the hotel's co-signature and the delegations it was made under: ${verified.reason}`)
        step(`  the same leaf with another content: ${forged.reason}`)
        return {
          blocked: verified.ok && !forged.ok,
          reason: `${REASON.evidenceVerified}: the hotel signed it`,
          detail: 'The hotel signed the confirmation with a key of its DID, signed the root of the conversation that holds it, and co-signed the anchored task root: it cannot deny it, nor claim it said anything else.',
        }
      } finally {
        await auditor.close()
      }
    })

    // 4. A compromised issuer (last: it revokes an endorsement of this world).
    const rogue = await attackerActor(deployment, 'rogue-issuer', ATTACKER_ACCOUNTS.rogueIssuer)
    closers.push(() => rogue.actor.close())
    await attack(4, 'compromised issuer', 'The Guides Association, compromised, endorses a rogue issuer for tours at 1.0; then the National Tourism Agency revokes its endorsement of the Guides Association', async () => {
      const guides = await openWorldActor(deployment, 'guides-association')
      const index = new EndorsementIndex()
      try {
        const list = new StatusListIssuer(guides.actor, guides.identifier, { chainId: deployment.network.chainId, address: deployment.contracts.statusList }, {
          stateFile: path.join(deployment.dataDir, 'guides-association.status-list.json'),
        })
        index.add(
          await issueEndorsement(guides.actor, {
            issuer: dids['guides-association'],
            subject: rogue.identifier.did,
            scope: [SKILL.tour],
            weight: 1,
            credentialStatus: list.entry(list.allocateIndex()),
          }),
        )
      } finally {
        await guides.actor.close()
      }
      // The rogue issuer's endorsement is found in an index; the others where the issuers publish them.
      const published = new DidServiceEndorsementSource(assistant.actor)
      const source = { endorsementsOf: (issuer: string) => (issuer === rogue.identifier.did ? index.endorsementsOf(issuer) : published.endorsementsOf(issuer)) }
      const webOfTrust = () => new WebOfTrust(assistant.actor, assistantTrustPolicy(dids, source), { statusChecker })
      const before = await webOfTrust().scoreIssuer(rogue.identifier.did, SKILL.tour)
      step(`  the rogue issuer scores ${before.score}: never more than the Guides Association's own 0.9`)
      const nta = await openWorldActor(deployment, 'nta')
      try {
        const endorsement = deployment.endorsements.find((e) => e.endorser === 'nta' && e.endorsed === 'guides-association')!
        const list = new StatusListIssuer(nta.actor, nta.identifier, { chainId: deployment.network.chainId, address: deployment.contracts.statusList }, {
          stateFile: path.join(deployment.dataDir, 'nta.status-list.json'),
        })
        await list.revoke(endorsement.statusIndex)
      } finally {
        await nta.actor.close()
      }
      const after = webOfTrust()
      const rogueAfter = await after.scoreIssuer(rogue.identifier.did, SKILL.tour)
      const tourismBoard = await after.scoreIssuer(dids['tourism-board'], SKILL.tour)
      step(`  after the revocation: the rogue issuer scores ${rogueAfter.score}; the Tourism Board falls back to ${tourismBoard.score}, its direct endorsement by the NTA`)
      return {
        blocked: before.score <= 0.9 && rogueAfter.score === 0,
        reason: `score at most ${before.score}, then ${rogueAfter.score}`,
        detail: 'A path is worth the product of its weights, so an endorsement by the Guides Association is never worth more than the Guides Association itself; and one revocation on-chain cuts everything that hung on it.',
      }
    })

    outcomes.sort((a, b) => a.id - b.id)
    heading('Attacks')
    for (const o of outcomes) step(`${String(o.id).padEnd(2)} ${o.name.padEnd(20)} ${o.blocked ? 'blocked' : 'NOT BLOCKED'}  ${o.reason}`)
    step(`Events written to ${events.file}`)
    return { outcomes, trip, eventsFile: events.file }
  } finally {
    for (const close of closers.reverse()) await close().catch(() => {})
    await stopAgents(agents)
    await assistant.actor.close()
    await web.close()
    deployer.provider?.destroy()
  }
}

/** A temporary chain and world, for the commands that must not change the shared one. */
export async function withTemporaryWorld<T>(port: number, work: (deployment: Deployment) => Promise<T>): Promise<T> {
  const chain: LocalChain = await startLocalChain({ port })
  const dir = mkdtempSync(path.join(tmpdir(), 'trip-planner-'))
  try {
    const { deployment } = await setupWorld({ rpcUrl: chain.rpcUrl, dataDir: dir })
    return await work(deployment)
  } finally {
    await chain.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  setLogLevel(LogLevel.ERROR)
  runMain(async () => {
    const report = await withTemporaryWorld(ATTACKS_CHAIN_PORT, (deployment) => runAttacks({ deployment, narrator: consoleNarrator(deployment) }))
    if (report.outcomes.some((o) => !o.blocked)) process.exitCode = 1
  })
}

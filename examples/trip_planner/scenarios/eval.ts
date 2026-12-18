/**
 * `npm run trip:eval`: the evaluation report, on a temporary chain and world.
 *
 *   npm run trip:eval [-- --runs <n>] [-- --out <folder>]
 *
 * It writes reports/eval-<time>.json and reports/eval-<time>.csv with:
 *
 * - latency and messages per trip and per request, with and without the
 *   trust layer (`--runs` trips each, default 3);
 * - the time to verify a candidate (its card, then its presentation, the
 *   challenge round trip included) and a delegation chain;
 * - the time to score an issuer as the trust graph grows: the path algorithm
 *   alone on large graphs, the full walk with signed endorsements on small
 *   ones;
 * - the size of an inclusion proof as the log grows, up to 2^16 leaves;
 * - the gas of every transaction: deployments, Agent Card services,
 *   revocations, the anchor;
 * - the outcome of every attack (`trip:attacks`).
 */
import { LogLevel, setLogLevel } from '@google/adk'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import {
  type Actor,
  createActor,
  createIdentity,
  createStatusChecker,
  EndorsementIndex,
  hardhatAccount,
  independentTrustPaths,
  inclusionProof,
  issueEndorsement,
  leafHash,
  merkleRoot,
  parseDelegation,
  proveNested,
  randomTaskId,
  TaskLog,
  type TrustEdge,
  verifyDelegationChain,
  WebOfTrust,
} from 'trust-aware-agentic-ai'
import { launchAgents, stopAgents } from '../agents/launcher.js'
import { issueTaskDelegations, planDelegation } from '../assistant/delegations.js'
import { mandateRequestFrom } from '../assistant/extract.js'
import type { Narrator } from '../assistant/planner.js'
import { mandateArbiters } from '../assistant/policy.js'
import { serveIssuersWeb } from '../issuers/web.js'
import { signMandate } from '../wallet/mandate.js'
import { keyStoreSecret, openWorldActor } from '../world/actors.js'
import { ACTION, actionSchemasOf } from '../world/actions.js'
import { AGENTS, nameOfDid, SKILL } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { type Deployment, EXAMPLE_ROOT } from '../world/deployment.js'
import { type AttackOutcome, runAttacks, withTemporaryWorld } from './attacks.js'
import { collectingNarrator, consoleNarrator } from './narrative.js'
import { runTrip, type TripOutcome } from './trip.js'

/** Port of the temporary chain of `npm run trip:eval`. */
export const EVAL_CHAIN_PORT = 8576

export interface EvalOptions {
  deployment: Deployment
  narrator: Narrator
  /** Trips with and without the trust layer (default 3 each). */
  runs?: number
  /** Iterations of the delegation chain check (default 20). */
  chainIterations?: number
  /** Issuers of the graphs scored by the path algorithm alone (default 10 to 10,000). */
  algorithmSizes?: number[]
  /** Issuers of the graphs scored with signed endorsements (default 4, 8, 16). */
  verifiedSizes?: number[]
  /** Largest log, as a power of two (default 16). */
  maxProofExponent?: number
  /** Run the attacks too (default true); they revoke an endorsement of the world, so they come last. */
  attacks?: boolean
  /** Folder of the reports (default reports/). */
  out?: string
}

export interface Stats {
  n: number
  mean: number
  median: number
  p95: number
  min: number
  max: number
}

export function stats(values: readonly number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0
  const round = (v: number) => Math.round(v * 100) / 100
  return {
    n: sorted.length,
    mean: round(sorted.reduce((s, v) => s + v, 0) / Math.max(1, sorted.length)),
    median: round(at(0.5)),
    p95: round(at(0.95)),
    min: round(sorted[0] ?? 0),
    max: round(sorted.at(-1) ?? 0),
  }
}

export interface EvalReport {
  createdAt: string
  runs: number
  trips: Record<'trust' | 'baseline', { durationMs: Stats; messages: Stats; requests: Record<string, Stats>; total: number[] }>
  verification: { cardMs: Stats; presentationMs: Stats; delegationChainMs: Stats }
  scoring: {
    algorithm: Array<{ issuers: number; edges: number; paths: number; ms: Stats }>
    verified: Array<{ issuers: number; endorsements: number; visited: number; score: number; ms: number }>
  }
  proofs: Array<{ leaves: number; hashes: number; bytes: number; rootMs: number }>
  tripProof?: { conversationLeaves: number; taskLeaves: number; hashes: number }
  gas: Array<{ transaction: string; gas: number }>
  attacks: AttackOutcome[]
}

/** A seeded pseudo-random generator, so that the synthetic graphs are the same at every run. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** A layered graph: anchors, then three layers, each issuer endorsed by up to three issuers of the layer before. */
export function syntheticGraph(issuers: number, seed = 42): { edges: TrustEdge[]; anchors: string[]; target: string } {
  const next = random(seed)
  const size = Math.max(1, Math.floor(issuers / 4))
  const layers = [0, 1, 2, 3].map((l) => Array.from({ length: l === 3 ? issuers - 3 * size : size }, (_, i) => `did:example:${l}-${i}`))
  const edges: TrustEdge[] = []
  for (let l = 1; l < 4; l++) {
    for (const endorsed of layers[l]!) {
      const endorsers = new Set<string>()
      for (let k = 0; k < Math.min(3, layers[l - 1]!.length); k++) endorsers.add(layers[l - 1]![Math.floor(next() * layers[l - 1]!.length)]!)
      for (const endorser of endorsers) edges.push({ endorser, endorsed, weight: Math.round((0.5 + next() / 2) * 100) / 100 })
    }
  }
  return { edges, anchors: layers[0]!, target: layers[3]!.at(-1)! }
}

export async function runEval(options: EvalOptions): Promise<{ report: EvalReport; files: { json: string; csv: string } }> {
  const { deployment, narrator } = options
  const { heading, step } = narrator
  const runs = options.runs ?? 3
  const quiet = () => collectingNarrator(deployment)

  // 1. Trips, with and without the trust layer.
  const trips: Record<'trust' | 'baseline', TripOutcome[]> = { trust: [], baseline: [] }
  for (const mode of ['trust', 'baseline'] as const) {
    heading(`Trips ${mode === 'trust' ? 'with' : 'without'} the trust layer`)
    const trust = mode === 'trust'
    const web = trust ? await serveIssuersWeb({ dataDir: deployment.dataDir, port: deployment.issuersWebPort }) : undefined
    const agents = await launchAgents({ deployment, trust, mode: 'in-process' })
    try {
      for (let i = 0; i < runs; i++) {
        const trip = await runTrip({ deployment, trust, narrator: quiet(), wallet: 'in-process', yes: true, agents: 'running' })
        trips[mode].push(trip)
        step(`  trip ${i + 1}: ${trip.durationMs} ms, ${trip.messages} messages, ${trip.requests.length} requests, €${trip.total.amount}`)
      }
    } finally {
      await stopAgents(agents)
      await web?.close()
    }
  }
  const tripStats = (outcomes: TripOutcome[]) => {
    const steps = [...new Set(outcomes.flatMap((t) => t.requests.map((r) => r.step)))]
    return {
      durationMs: stats(outcomes.map((t) => t.durationMs)),
      messages: stats(outcomes.map((t) => t.messages)),
      requests: Object.fromEntries(steps.map((s) => [s, stats(outcomes.flatMap((t) => t.requests.filter((r) => r.step === s).map((r) => r.durationMs)))])),
      total: outcomes.map((t) => t.total.amount),
    }
  }

  // 2. Verification: candidates, from the trips; delegation chains, measured here.
  heading('Verification')
  const verifications = trips.trust.flatMap((t) => t.verifications)
  const delegationChainMs = await measureDelegationChain(deployment, trips.trust[0]!, options.chainIterations ?? 20)
  step(`  delegation chain D0 → D1 → request: ${delegationChainMs.median} ms (median of ${delegationChainMs.n})`)

  // 3. Scoring as the graph grows.
  heading('Scoring')
  const algorithm = (options.algorithmSizes ?? [10, 100, 1000, 10_000]).map((issuers) => {
    const graph = syntheticGraph(issuers)
    const times: number[] = []
    let paths = 0
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      paths = independentTrustPaths(graph.edges, graph.anchors, graph.target, 3).length
      times.push(performance.now() - start)
    }
    step(`  path algorithm, ${issuers} issuers, ${graph.edges.length} endorsements: ${stats(times).median} ms`)
    return { issuers, edges: graph.edges.length, paths, ms: stats(times) }
  })
  const verified = await measureVerifiedScoring(deployment, options.verifiedSizes ?? [4, 8, 16])
  for (const v of verified) step(`  full walk, ${v.issuers} issuers, ${v.endorsements} signed endorsements: ${v.ms} ms`)

  // 4. Proof size.
  heading('Proofs')
  const proofs: EvalReport['proofs'] = []
  for (let e = 1; e <= (options.maxProofExponent ?? 16); e++) {
    const leaves = Array.from({ length: 2 ** e }, (_, i) => leafHash(`leaf ${i}`))
    const start = performance.now()
    merkleRoot(leaves)
    const rootMs = Math.round((performance.now() - start) * 100) / 100
    const hashes = inclusionProof(leaves, leaves.length - 1).path.length
    proofs.push({ leaves: leaves.length, hashes, bytes: hashes * 32, rootMs })
  }
  step(`  ${proofs.map((p) => `${p.leaves} leaves: ${p.hashes} hashes`).filter((_, i) => i % 3 === 0 || i === proofs.length - 1).join('; ')}`)
  const finish = trips.trust[0]!.finish

  // 5. Gas.
  heading('Gas')
  const gas: EvalReport['gas'] = [
    { transaction: 'deploy ERC-1056 registry', gas: Number(deployment.deploymentGas.registry) },
    { transaction: 'deploy StatusList', gas: Number(deployment.deploymentGas.statusList) },
    { transaction: 'deploy TaskAnchor', gas: Number(deployment.deploymentGas.taskAnchor) },
    { transaction: 'deploy RulingRegistry', gas: Number(deployment.deploymentGas.rulingRegistry) },
    ...Object.entries(deployment.serviceGas).map(([agent, g]) => ({ transaction: `AgentCard service (${nameOfDid(deployment.dids, deployment.dids[agent as keyof typeof deployment.dids])})`, gas: Number(g) })),
    ...Object.entries(deployment.endorsementServiceGas).map(([issuer, g]) => ({ transaction: `EndorsementList service (${nameOfDid(deployment.dids, deployment.dids[issuer as keyof typeof deployment.dids])})`, gas: Number(g) })),
    ...deployment.revocations.map((r) => ({ transaction: `revocation (status list, ${r.issuer})`, gas: Number(r.gasUsed) })),
    ...trips.trust.flatMap((t, i) => (t.finish?.anchor ? [{ transaction: `anchor of a task root (trip ${i + 1})`, gas: Number(t.finish.anchor.gasUsed) }] : [])),
  ]
  for (const g of gas.filter((g, i, all) => all.findIndex((o) => o.transaction.split(' (')[0] === g.transaction.split(' (')[0]) === i)) {
    step(`  ${g.transaction.split(' (')[0]!.padEnd(28)} ${g.gas.toLocaleString('en-US')}`)
  }

  // 6. Attacks, last.
  let attacks: AttackOutcome[] = []
  if (options.attacks !== false) {
    heading('Attacks')
    attacks = (await runAttacks({ deployment, narrator: quiet(), eventsDir: path.join(EXAMPLE_ROOT, 'events') })).outcomes
    for (const a of attacks) step(`  ${a.id}. ${a.name}: ${a.blocked ? 'blocked' : 'NOT BLOCKED'} (${a.reason})`)
  }

  const report: EvalReport = {
    createdAt: new Date().toISOString(),
    runs,
    trips: { trust: tripStats(trips.trust), baseline: tripStats(trips.baseline) },
    verification: {
      cardMs: stats(verifications.map((v) => v.cardMs)),
      presentationMs: stats(verifications.map((v) => v.presentationMs)),
      delegationChainMs,
    },
    scoring: { algorithm, verified },
    proofs,
    ...(finish?.size ? { tripProof: tripProofOf(deployment, trips.trust[0]!) } : {}),
    gas,
    attacks,
  }
  const files = writeReport(report, options.out ?? path.join(EXAMPLE_ROOT, 'reports'))
  heading('Report')
  step(`  ${files.json}`)
  step(`  ${files.csv}`)
  return { report, files }
}

/** The size of the nested proof of the hotel's confirmation in a trip, from the assistant's log. */
function tripProofOf(deployment: Deployment, trip: TripOutcome): EvalReport['tripProof'] {
  const log = new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
  const { dids } = deployment
  const confirmation = log.entries(trip.taskId).find((e) => e.claims.kind === 'response' && e.claims.step === 'booking' && e.claims.iss === dids.hotel)
  if (!confirmation) return undefined
  const proof = proveNested(log, trip.taskId, dids.assistant, dids.hotel, confirmation.hash)
  return { conversationLeaves: proof.inner.size, taskLeaves: proof.outer.size, hashes: proof.inner.path.length + proof.outer.path.length }
}

/** The hotel's check of its root of D0 → D1 → request, measured in a loop. */
async function measureDelegationChain(deployment: Deployment, trip: TripOutcome, iterations: number) {
  const alice = await openWorldActor(deployment, 'alice')
  let jwt: string
  try {
    const request = mandateRequestFrom(trip.proposal, { delegate: deployment.dids.assistant, arbiters: mandateArbiters(deployment) })
    const signed = await signMandate(alice, deployment, request, {
      nameOf: (did) => nameOfDid(deployment.dids, did),
      review: async () => 'sign',
      confirmLowering: async () => false,
    })
    if (!signed.signed) throw new Error('no mandate')
    const root = signed.roots.find((r) => r.component === 'hotel')
    if (!root) throw new Error('the mandate has no hotel')
    jwt = root.jwt
  } finally {
    await alice.actor.close()
  }
  const d0 = parseDelegation(jwt)
  if (!d0.ok) throw new Error('invalid mandate')
  const assistant = await openWorldActor(deployment, 'assistant')
  const taskId = randomTaskId()
  let d1jwt: string
  try {
    const plan = planDelegation(d0.delegation, {
      did: deployment.dids.hotel,
      name: AGENTS.hotel.name,
      action: ACTION.hotel,
      schemas: actionSchemasOf(SKILL.hotel),
      arbiter: deployment.dids.arbiter,
    })
    if (!plan.ok) throw new Error(plan.errors.join('; '))
    d1jwt = (await issueTaskDelegations(assistant, deployment, [plan.delegation], taskId))[0]!.jwt
  } finally {
    await assistant.actor.close()
  }
  const hotel = await openWorldActor(deployment, 'hotel')
  try {
    const d1 = parseDelegation(d1jwt)
    if (!d1.ok) throw new Error('invalid delegation')
    const statusChecker = createStatusChecker({ provider: hotel.actor.provider, chainId: deployment.network.chainId })
    const times: number[] = []
    for (let i = 0; i < iterations; i++) {
      const result = await verifyDelegationChain(
        hotel.actor,
        [jwt, d1jwt],
        {
          signer: deployment.dids.assistant,
          audience: deployment.dids.hotel,
          action: ACTION.hotel,
          constraints: { ...d1.delegation.constraints, maxAmount: { amount: 390, currency: 'EUR' } },
          taskId,
          contextId: taskId,
          authorization: d1.delegation.hash,
        },
        { schemas: actionSchemasOf(SKILL.hotel), statusChecker, maxDepth: 2, acceptedArbiters: [deployment.dids.arbiter] },
      )
      if (!result.ok) throw new Error(`the chain does not verify: ${result.reason}`)
      times.push(result.durationMs)
    }
    return stats(times)
  } finally {
    await hotel.actor.close()
  }
}

/** Scores the last issuer of a layered graph of signed endorsements, with every signature verified. */
async function measureVerifiedScoring(deployment: Deployment, sizes: number[]) {
  const assistant = await openWorldActor(deployment, 'assistant')
  const results: EvalReport['scoring']['verified'] = []
  try {
    for (const issuers of sizes) {
      const actors: Array<{ actor: Actor; did: string }> = []
      try {
        for (let i = 0; i < issuers; i++) {
          const key = hardhatAccount(100 + i)
          const actor = await createActor({
            name: `graph-${issuers}-${i}`,
            dataDir: path.join(deployment.dataDir, 'eval-graph'),
            ethr: deployment.network,
            fresh: true,
            secretKey: keyStoreSecret(key.privateKey),
          })
          actors.push({ actor, did: (await createIdentity(actor, { alias: 'issuer', privateKey: key.privateKey })).did })
        }
        const graph = syntheticGraph(issuers)
        const didOf = (id: string) => {
          const [l, i] = id.replace('did:example:', '').split('-').map(Number)
          const size = Math.max(1, Math.floor(issuers / 4))
          return actors[l! * size + i!]!
        }
        const index = new EndorsementIndex()
        for (const edge of graph.edges) {
          const endorser = didOf(edge.endorser)
          index.add(await issueEndorsement(endorser.actor, { issuer: endorser.did, subject: didOf(edge.endorsed).did, scope: [SKILL.tour], weight: edge.weight }))
        }
        const web = new WebOfTrust(assistant.actor, { anchors: graph.anchors.map((a) => ({ did: didOf(a).did, skills: [SKILL.tour] })), endorsements: index, maxHops: 3 })
        const start = performance.now()
        const scored = await web.scoreIssuer(didOf(graph.target).did, SKILL.tour)
        results.push({ issuers, endorsements: graph.edges.length, visited: scored.visited, score: scored.score, ms: Math.round((performance.now() - start) * 100) / 100 })
      } finally {
        await Promise.all(actors.map((a) => a.actor.close()))
      }
    }
  } finally {
    await assistant.actor.close()
  }
  return results
}

/** Writes the report as JSON, and flattened as CSV rows: section, metric, label, value, unit. */
export function writeReport(report: EvalReport, folder: string): { json: string; csv: string } {
  mkdirSync(folder, { recursive: true })
  const stamp = report.createdAt.replace(/[:.]/g, '-')
  const json = path.join(folder, `eval-${stamp}.json`)
  const csv = path.join(folder, `eval-${stamp}.csv`)
  writeFileSync(json, JSON.stringify(report, null, 2) + '\n')
  const rows: Array<[string, string, string, string | number, string]> = []
  const statRows = (section: string, metric: string, label: string, s: Stats, unit: string) => {
    for (const k of ['mean', 'median', 'p95', 'min', 'max', 'n'] as const) rows.push([section, `${metric} ${k}`, label, s[k], k === 'n' ? 'count' : unit])
  }
  for (const mode of ['trust', 'baseline'] as const) {
    const t = report.trips[mode]
    statRows('trip', 'duration', mode, t.durationMs, 'ms')
    statRows('trip', 'messages', mode, t.messages, 'count')
    for (const [s, st] of Object.entries(t.requests)) statRows('request', `${s} latency`, mode, st, 'ms')
  }
  statRows('verification', 'Agent Card', 'trust', report.verification.cardMs, 'ms')
  statRows('verification', 'presentation (with the challenge round trip)', 'trust', report.verification.presentationMs, 'ms')
  statRows('verification', 'delegation chain', 'trust', report.verification.delegationChainMs, 'ms')
  for (const a of report.scoring.algorithm) statRows('scoring', 'path algorithm', `${a.issuers} issuers, ${a.edges} endorsements`, a.ms, 'ms')
  for (const v of report.scoring.verified) rows.push(['scoring', 'full walk', `${v.issuers} issuers, ${v.endorsements} endorsements`, v.ms, 'ms'])
  for (const p of report.proofs) rows.push(['proof', 'inclusion proof size', `${p.leaves} leaves`, p.bytes, 'bytes'])
  for (const g of report.gas) rows.push(['gas', g.transaction, '', g.gas, 'gas'])
  for (const a of report.attacks) rows.push(['attack', `${a.id}. ${a.name}`, a.reason, a.blocked ? 'blocked' : 'not blocked', ''])
  const cell = (v: string | number) => (typeof v === 'number' ? String(v) : /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  writeFileSync(csv, ['section,metric,label,value,unit', ...rows.map((r) => r.map(cell).join(','))].join('\n') + '\n')
  return { json, csv }
}

if (isMain(import.meta.url)) {
  setLogLevel(LogLevel.ERROR)
  runMain(async () => {
    const { values } = parseArgs({ options: { runs: { type: 'string' }, out: { type: 'string' } } })
    await withTemporaryWorld(EVAL_CHAIN_PORT, (deployment) =>
      runEval({
        deployment,
        narrator: consoleNarrator(deployment),
        ...(values.runs ? { runs: Number(values.runs) } : {}),
        ...(values.out ? { out: path.resolve(values.out) } : {}),
      }),
    )
  })
}

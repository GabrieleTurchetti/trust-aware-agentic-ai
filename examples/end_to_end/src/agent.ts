/**
 * Entry point of one agent process: Booking, ITA Airways, Airline B, Grand
 * Hotel or Hotel B. It runs until it receives SIGTERM or SIGINT.
 *
 *   tsx src/agent.ts <booking|ita|airline-b|grandhotel|hotel-b> \
 *     --deployment <file> --events <file> --run-id <id> [--no-trust]
 *
 * The secret of the agent's private key store comes in the AGENT_SECRET_KEY
 * environment variable. The demo and the tests start the agents this way,
 * through src/launcher.ts, after the setup.
 *
 * The process opens its own Veramo agent (its keys and its credentials),
 * builds its ADK agent and serves it with the SSI extension of the library:
 * the Agent Card is signed here, with the agent's key. Every check it makes is
 * appended to the run's event log.
 */
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { type BaseAgent, LogLevel, setLogLevel } from '@google/adk'
import { crawlRegistry, createStatusChecker, type DiscoveryIndex, EventLog } from 'trust-aware-agentic-ai'
import { adkAgentName, serveSsiAgent, SsiClient } from 'trust-aware-agentic-ai/adk'
import { BookingAgent } from './booking.js'
import { AGENTS, type Deployment, nameOf, SERVER_AGENTS, type ServerAgentId, SKILL_CARDS, trustedIssuerDids } from './cast.js'
import { ProviderAgent } from './providers.js'
import { openActor } from './setup.js'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    deployment: { type: 'string' },
    events: { type: 'string' },
    'run-id': { type: 'string' },
    'no-trust': { type: 'boolean', default: false },
  },
})
const id = positionals[0] as ServerAgentId
const secret = process.env.AGENT_SECRET_KEY
delete process.env.AGENT_SECRET_KEY
if (!SERVER_AGENTS.includes(id) || !values.deployment || !values.events || !values['run-id'] || !secret) {
  console.error(
    `usage: AGENT_SECRET_KEY=<secret> tsx src/agent.ts <${SERVER_AGENTS.join('|')}> --deployment <file> --events <file> --run-id <id> [--no-trust]`,
  )
  process.exit(2)
}

// ADK logs at INFO level by default; its warnings and errors are enough here.
setLogLevel(LogLevel.WARN)

const deployment = JSON.parse(readFileSync(values.deployment, 'utf8')) as Deployment
const profile = AGENTS[id]
const trust = !values['no-trust']
const step = (line: string) => console.log(line)
const name = (did: string | undefined) => nameOf(deployment, did)
/** The line with the DIDs of the deployment replaced by names, for readability. */
const withNames = (line: string) => line.replace(/did:ethr:(?:\w+:)?0x[0-9a-fA-F]+/g, (did) => name(did))
const log = new EventLog({ file: values.events, runId: values['run-id'] })
// Booking serves the Assistant (phase 1) and verifies the providers (phase 3); the providers serve Booking (phase 3).
const serverPhase = id === 'booking' ? 'phase 1' : 'phase 3'

const { actor, identifier } = await openActor(deployment, id, secret)
const credentials = (await actor.agent.dataStoreORMGetVerifiableCredentials()).map((c) => c.verifiableCredential)

let agent: BaseAgent
if (id === 'booking') {
  const client = new SsiClient({
    actor,
    identifier,
    trust,
    statusChecker: createStatusChecker({ provider: actor.provider, chainId: deployment.network.chainId }),
    onCheck: (check) =>
      log.record({ phase: 'phase 3', check: `${check.check} (${check.name})`, verifier: identifier.did, holder: check.did, result: check.result }),
  })
  let index: Promise<DiscoveryIndex> | undefined
  const discover = () =>
    (index ??= crawlRegistry(actor, { exclude: [identifier.did] }).then(
      ({ index, identities, skipped }) => {
        step(`Local index built from the registry: ${identities.length} DIDs with an Agent Card, ${index.size} indexed (Booking's own left out)`)
        for (const skill of index.skills) step(`  ${skill}: ${index.lookup(skill).map((e) => e.name).join(', ')}`)
        for (const s of skipped) step(`  skipped ${s.identity}: ${s.reason}`)
        return index
      },
      (e: unknown) => {
        index = undefined
        throw e
      },
    ))
  agent = new BookingAgent({
    name: 'booking',
    description: profile.description,
    client,
    discover,
    trustedIssuers: trustedIssuerDids(deployment, 'booking'),
    step,
    nameOf: name,
    onDecision: (decision) =>
      log.record({
        phase: 'phase 3',
        check: `selection (${decision.name})`,
        verifier: identifier.did,
        holder: decision.did,
        result: { ok: decision.accepted, reason: decision.reason, durationMs: decision.durationMs },
      }),
  })
} else {
  agent = new ProviderAgent({ name: adkAgentName(profile.name), description: profile.description, provider: id, log: step, nameOf: name })
}

const skill = profile.skill!
const server = await serveSsiAgent(agent, {
  actor,
  identifier,
  card: { name: profile.name, description: profile.description, skills: [{ id: skill, ...SKILL_CARDS[skill]! }] },
  credentials,
  port: deployment.ports[id],
  trust,
  onCheck: (check) =>
    log.record({
      phase: serverPhase,
      check: `${check.check} (${name(check.caller)})`,
      verifier: identifier.did,
      ...(check.caller ? { holder: check.caller } : {}),
      result: check.result,
    }),
  log: (line) => step(withNames(line)),
})
const signature = server.card.signatures?.[0]
const kid = signature ? (JSON.parse(Buffer.from(signature.protected, 'base64url').toString('utf8')) as { kid: string }).kid : undefined
step(`listening on ${server.url}, Agent Card ${kid ? `signed with ${kid}` : 'not signed (trust layer disabled)'}`)

const stop = () => {
  void server
    .close()
    .then(() => actor.close())
    .finally(() => process.exit(0))
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

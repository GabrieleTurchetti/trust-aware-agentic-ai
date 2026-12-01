/**
 * Fixtures shared by the unit tests: temporary directories, actors with a
 * did:ethr, a network that is never contacted, and JWT helpers.
 */
import { KmsEthereumSigner } from '@veramo/did-provider-ethr'
import { Contract } from 'ethers'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  type Actor,
  controllerKey,
  createActor,
  createIdentity,
  ethereumAddressOf,
  type EthrNetwork,
  type IIdentifier,
} from 'trust-aware-agentic-ai'

/**
 * Ports of the local chains started by the test files that need one. They
 * differ from the ports of examples/veramo_credentials (8545 for its demo,
 * 8546 for its tests), of examples/end_to_end (8560 to 8563) and of
 * examples/trip_planner (8570 to 8579), so everything can run at the same
 * time. HTTP servers use free ports.
 */
export const TEST_PORTS = {
  chain: 8547,
  identity: 8548,
  status: 8549,
  verification: 8550,
  jws: 8551,
  cards: 8552,
  challenge: 8553,
  discovery: 8554,
  adk: 8555,
  anchor: 8556,
  trust: 8557,
  delegation: 8558,
  tasklog: 8559,
} as const

/**
 * A did:ethr network whose JSON-RPC endpoint is never contacted. Creating
 * identities, issuing credentials and signing presentations work without a
 * chain; resolving a DID does not.
 */
export const OFFLINE_NETWORK: EthrNetwork = {
  name: 'development',
  chainId: 31337,
  rpcUrl: 'http://127.0.0.1:9',
  registry: '0x0000000000000000000000000000000000000001',
}

export const FLIGHT_SKILL = 'flight-booking'

export function tempDir(prefix: string): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), `trust-aware-agentic-ai-${prefix}-`))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export interface TestActor {
  actor: Actor
  id: IIdentifier
}

/** Creates one actor per name, each with its own database, keys and did:ethr. */
export async function createActors<N extends string>(
  names: readonly N[],
  dataDir: string,
  ethr: EthrNetwork,
): Promise<Record<N, TestActor>> {
  const entries = await Promise.all(
    names.map(async (name) => {
      const actor = await createActor({ name, dataDir, ethr })
      return [name, { actor, id: await createIdentity(actor, { alias: name }) }] as const
    }),
  )
  return Object.fromEntries(entries) as Record<N, TestActor>
}

export async function closeActors(actors: Partial<Record<string, TestActor>>): Promise<void> {
  await Promise.all(Object.values(actors).map((a) => a?.actor.close()))
}

/** Decodes the payload of a compact JWT, without verifying it. */
export function jwtPayload(jwt: string): Record<string, any> {
  return JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8'))
}

/**
 * Re-encodes a JWT with a modified payload and the original signature, as an
 * attacker without the signer's key would have to do.
 */
export function tamperJwt(jwt: string, mutate: (payload: Record<string, any>) => void): string {
  const [header, , signature] = jwt.split('.')
  const payload = jwtPayload(jwt)
  mutate(payload)
  return `${header}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${signature}`
}

/** A local HTTP server that serves JSON documents (Agent Cards) at chosen paths, on a free port. */
export interface JsonServer {
  baseUrl: string
  /** Serves `body` at `path`; `undefined` removes it (404). */
  set(path: string, body: unknown): string
  close(): Promise<void>
}

export async function startJsonServer(): Promise<JsonServer> {
  const documents = new Map<string, unknown>()
  const server: Server = createServer((req, res) => {
    const body = documents.get(req.url ?? '')
    if (body === undefined) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    baseUrl,
    set(path, body) {
      if (body === undefined) documents.delete(path)
      else documents.set(path, body)
      return `${baseUrl}${path}`
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/**
 * Transfers the ownership of a did:ethr to another address (ERC-1056
 * `changeOwner`), as after a key rotation: the DID document no longer lists
 * the original public key. The identity must hold some ETH.
 */
export async function changeOwner(actor: Actor, identifier: IIdentifier, newOwner: string): Promise<void> {
  const signer = new KmsEthereumSigner(controllerKey(identifier), { agent: actor.agent }, actor.provider)
  const registry = new Contract(actor.ethr.registry, ['function changeOwner(address identity, address newOwner)'], signer)
  const tx = await registry.changeOwner!(ethereumAddressOf(identifier), newOwner)
  await tx.wait()
}

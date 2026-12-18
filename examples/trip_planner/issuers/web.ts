/**
 * The issuers' web: the websites where the issuers publish the endorsements
 * they received, one list per issuer, at the URL of the `EndorsementList`
 * service of their DID document; and where the Consumer Arbitration Board
 * publishes its credentials, at the URL of its `CredentialList` service, and
 * its card: who it is and which rules it applies.
 *
 *   npx tsx issuers/web.ts                  serves data/ on port 9409, until Ctrl+C
 *   npx tsx issuers/web.ts -- --port <p> --data <folder>
 *
 * The scenarios start it with the agents. It is a plain static server: the
 * lists are untrusted, and every credential in them is verified by whoever
 * reads it. The setup writes the lists under `<data>/issuers-web/`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { CredentialListDocument, EndorsementListDocument } from 'trust-aware-agentic-ai'
import { DEMO_ISSUERS_WEB_PORT, type IssuerId, ISSUER_IDS } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR } from '../world/deployment.js'

/** Folder of the issuers' web inside the data folder. */
export const ISSUERS_WEB_FOLDER = 'issuers-web'

/** Path of an issuer's list of endorsements on the issuers' web. */
export function endorsementListPath(issuer: IssuerId): string {
  return `/issuers/${issuer}/endorsements.json`
}

export function endorsementListUrl(port: number, issuer: IssuerId): string {
  return `http://localhost:${port}${endorsementListPath(issuer)}`
}

function fileOf(dataDir: string, issuer: IssuerId): string {
  return path.join(dataDir, ISSUERS_WEB_FOLDER, 'issuers', issuer, 'endorsements.json')
}

/** Writes an issuer's list where the issuers' web serves it. */
export function publishEndorsementList(dataDir: string, issuer: IssuerId, document: EndorsementListDocument): void {
  writeJson(fileOf(dataDir, issuer), document)
}

/** Path of the arbiter's list of credentials on the issuers' web. */
export const ARBITER_CREDENTIALS_PATH = '/arbiters/arbiter/credentials.json'

export function arbiterCredentialsUrl(port: number): string {
  return `http://localhost:${port}${ARBITER_CREDENTIALS_PATH}`
}

function arbiterFile(dataDir: string): string {
  return path.join(dataDir, ISSUERS_WEB_FOLDER, 'arbiters', 'arbiter', 'credentials.json')
}

/** Writes the arbiter's list of credentials where the issuers' web serves it. */
export function publishArbiterCredentials(dataDir: string, document: CredentialListDocument): void {
  writeJson(arbiterFile(dataDir), document)
}

/** The arbiter's card: the `cardUrl` of the arbiters in Alice's mandate. Informational, unsigned. */
export interface ArbiterCard {
  name: string
  did: string
  /** The ids of the deterministic rules it applies, e.g. `overcharge-v1`. */
  rules: string[]
  /** Where its arbitration credential is listed. */
  credentials: string
}

/** Path of the arbiter's card on the issuers' web. */
export const ARBITER_CARD_PATH = '/arbiters/arbiter/card.json'

export function arbiterCardUrl(port: number): string {
  return `http://localhost:${port}${ARBITER_CARD_PATH}`
}

function arbiterCardFile(dataDir: string): string {
  return path.join(dataDir, ISSUERS_WEB_FOLDER, 'arbiters', 'arbiter', 'card.json')
}

/** Writes the arbiter's card where the issuers' web serves it. */
export function publishArbiterCard(dataDir: string, card: ArbiterCard): void {
  writeJson(arbiterCardFile(dataDir), card)
}

function writeJson(file: string, document: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(document, null, 2) + '\n')
}

export interface IssuersWeb {
  url: string
  close(): Promise<void>
}

/** Serves the lists written under `<dataDir>/issuers-web/`: GET of a known list only. */
export function serveIssuersWeb(options: { dataDir: string; port: number; host?: string }): Promise<IssuersWeb> {
  const routes = new Map(ISSUER_IDS.map((issuer) => [endorsementListPath(issuer), fileOf(options.dataDir, issuer)]))
  routes.set(ARBITER_CREDENTIALS_PATH, arbiterFile(options.dataDir))
  routes.set(ARBITER_CARD_PATH, arbiterCardFile(options.dataDir))
  const server: Server = createServer((req, res) => {
    const file = req.method === 'GET' ? routes.get(new URL(req.url ?? '/', 'http://localhost').pathname) : undefined
    if (!file || !existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(readFileSync(file))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host ?? 'localhost', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        url: `http://localhost:${port}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done())
            server.closeAllConnections()
          }),
      })
    })
  })
}

if (isMain(import.meta.url)) {
  runMain(async () => {
    const { values } = parseArgs({ options: { port: { type: 'string' }, data: { type: 'string' } } })
    const web = await serveIssuersWeb({
      dataDir: values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR,
      port: Number(values.port ?? DEMO_ISSUERS_WEB_PORT),
    })
    console.log(`Issuers' web at ${web.url}. Press Ctrl+C to stop it.`)
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
    })
    await web.close()
  })
}

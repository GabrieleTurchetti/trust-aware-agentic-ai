/**
 * Verifies an evidence bundle (src/evidence.ts) against a chain:
 *
 *   npm run -s verify-evidence -- <bundle.json> --rpc <url> --anchor <address> [--network <name>]
 *
 * - `--rpc`: a JSON-RPC endpoint of the chain;
 * - `--anchor`: the address of the `TaskAnchor` contract. It says which
 *   ERC-1056 registry the DIDs are resolved with;
 * - `--network`: the name of that chain in the DIDs, `did:ethr:<name>:…`
 *   (default `development`, the local chain).
 *
 * Anyone can run it: it holds no key, needs no account and sends no
 * transaction. Take the endpoint and the address from a source you trust, not
 * from whoever gave you the bundle: an anchor in a contract of their own
 * would prove nothing.
 *
 * It prints one line per check, and exits with 0 when the evidence verifies,
 * 1 when a check fails, and 2 when nothing could be verified (wrong
 * arguments, an unreadable file, a chain that does not answer).
 */
import { Contract } from 'ethers'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chainIdAt, createActor, createProvider, type EthrNetwork, evidenceReport, NETWORK_NAME, TASK_ANCHOR_ABI, verifyEvidence } from 'trust-aware-agentic-ai'

const USAGE = 'usage: npm run -s verify-evidence -- <bundle.json> --rpc <url> --anchor <TaskAnchor address> [--network <name>]'

function readBundle(file: string): unknown {
  try {
    return JSON.parse(readFileSync(path.resolve(file), 'utf8')) as unknown
  } catch (e) {
    throw new Error(`cannot read the bundle: ${(e as Error).message}`)
  }
}

/** The network the DIDs live on: the chain that answers at `rpcUrl` and the registry the anchor contract is bound to. */
async function networkOf(rpcUrl: string, anchor: string, name: string): Promise<EthrNetwork> {
  const chainId = await chainIdAt(rpcUrl)
  if (chainId === undefined) throw new Error(`no chain answers at ${rpcUrl}`)
  const provider = createProvider(rpcUrl, chainId)
  try {
    const registry = (await new Contract(anchor, TASK_ANCHOR_ABI, provider).registry!()) as string
    return { name, chainId, rpcUrl, registry }
  } catch {
    throw new Error(`no TaskAnchor contract at ${anchor} on chain ${chainId}`)
  } finally {
    provider.destroy()
  }
}

/** Verifies the bundle and prints the report; returns whether it verifies. */
async function main(): Promise<boolean> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { rpc: { type: 'string' }, anchor: { type: 'string' }, network: { type: 'string', default: NETWORK_NAME } },
  })
  const [file, ...others] = positionals
  if (!file || others.length > 0 || !values.rpc || !values.anchor) throw new Error(USAGE)
  const bundle = readBundle(file)
  const network = await networkOf(values.rpc, values.anchor, values.network)
  console.log(`Chain ${network.chainId} at ${network.rpcUrl}, TaskAnchor ${values.anchor}, ERC-1056 registry ${network.registry}`)
  // The auditor's own resolver, in a folder of its own that is deleted at the end. It creates no key.
  const dataDir = mkdtempSync(path.join(tmpdir(), 'verify-evidence-'))
  const auditor = await createActor({ name: 'auditor', dataDir, ethr: network })
  try {
    const verification = await verifyEvidence(auditor, bundle, { anchor: { chainId: network.chainId, address: values.anchor } })
    for (const line of evidenceReport(verification)) console.log(line)
    return verification.ok
  } finally {
    await auditor.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

main().then(
  (verified) => {
    process.exitCode = verified ? 0 : 1
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 2
  },
)

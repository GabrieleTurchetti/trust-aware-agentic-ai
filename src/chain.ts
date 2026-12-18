/**
 * Local Ethereum chain: lifecycle of the Hardhat node, contract deployment and
 * funding. Examples and tests call {@link setupLocalChain} and `stop()`
 * themselves, so a single command is enough and no separate terminal is needed.
 */
import { ContractFactory, type InterfaceAbi, JsonRpcProvider, parseEther, Wallet } from 'ethers'
import { EthereumDIDRegistry } from 'ethr-did-registry'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Root of the repository: the folder with package.json, hardhat.config.ts and the compiled artifacts. */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const HARDHAT_CHAIN_ID = 31337
/** Network name used in DIDs: `did:ethr:development:0x...`. */
export const NETWORK_NAME = 'development'

/**
 * Hardhat's default development account #0, the deployer. Its key is derived
 * from a public mnemonic and only ever holds value on the local chain: the
 * wallets of {@link hardhatWallet} sign for chain id 31337 only (EIP-155), so a
 * node of any other chain refuses their transactions, and
 * {@link assertLocalChain} refuses an endpoint that answers another chain id.
 */
export const HARDHAT_ACCOUNT_0 = {
  address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
} as const

export interface LocalChain {
  rpcUrl: string
  chainId: number
  port: number
  stop(): Promise<void>
}

export interface StartChainOptions {
  /** TCP port of the JSON-RPC server (default 8545). */
  port?: number
  /** How long to wait for the node to answer (default 60 s). */
  timeoutMs?: number
}

export function createProvider(rpcUrl: string, chainId = HARDHAT_CHAIN_ID): JsonRpcProvider {
  // cacheTimeout -1: the local chain mines instantly, so cached nonces and balances would be stale.
  const provider = new JsonRpcProvider(rpcUrl, { chainId, name: NETWORK_NAME }, { staticNetwork: true, cacheTimeout: -1 })
  provider.pollingInterval = 200
  return provider
}

/** The chain id answered by the JSON-RPC server at `rpcUrl`, or `undefined` when nothing answers. */
export async function chainIdAt(rpcUrl: string): Promise<number | undefined> {
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(1000),
    })
    const body = (await response.json()) as { result?: string }
    return body.result ? Number(body.result) : undefined
  } catch {
    return undefined
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Starts `hardhat node` as a child process and resolves once it answers JSON-RPC calls. */
export async function startLocalChain(options: StartChainOptions = {}): Promise<LocalChain> {
  const port = options.port ?? 8545
  const timeoutMs = options.timeoutMs ?? 60_000
  const rpcUrl = `http://127.0.0.1:${port}`

  if ((await chainIdAt(rpcUrl)) !== undefined) {
    throw new Error(`port ${port} is already in use: is another chain running?`)
  }
  const cli = path.join(PROJECT_ROOT, 'node_modules', 'hardhat', 'dist', 'src', 'cli.js')
  if (!existsSync(cli)) throw new Error(`hardhat is not installed (${cli} not found): run npm install at the repository root`)

  const child: ChildProcess = spawn(process.execPath, [cli, 'node', '--port', String(port)], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, HARDHAT_DISABLE_TELEMETRY_PROMPT: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output: string[] = []
  const keepTail = (chunk: Buffer) => {
    output.push(chunk.toString())
    if (output.length > 50) output.shift()
  }
  child.stdout?.on('data', keepTail)
  child.stderr?.on('data', keepTail)
  let exited = false
  child.once('exit', () => {
    exited = true
  })
  const killOnExit = () => {
    if (!exited) child.kill('SIGKILL')
  }
  process.once('exit', killOnExit)

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (exited) {
      process.off('exit', killOnExit)
      throw new Error(`hardhat node exited during startup:\n${output.join('')}`)
    }
    const chainId = await chainIdAt(rpcUrl)
    if (chainId !== undefined) {
      return {
        rpcUrl,
        chainId,
        port,
        async stop() {
          process.off('exit', killOnExit)
          if (exited) return
          const finished = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          child.kill('SIGTERM')
          // A pending timer would keep the process alive after the node exits: clear it.
          let timer: NodeJS.Timeout | undefined
          await Promise.race([finished, new Promise<void>((resolve) => (timer = setTimeout(resolve, 5000)))])
          clearTimeout(timer)
          if (!exited) {
            child.kill('SIGKILL')
            await finished
          }
        },
      }
    }
    await sleep(150)
  }
  child.kill('SIGKILL')
  process.off('exit', killOnExit)
  throw new Error(`hardhat node did not answer within ${timeoutMs} ms:\n${output.join('')}`)
}

/** A wallet for Hardhat's default account #0, connected to the chain. It signs for chain id 31337 only. */
export function hardhatWallet(rpcUrl: string): Wallet {
  return new Wallet(HARDHAT_ACCOUNT_0.privateKey, createProvider(rpcUrl, HARDHAT_CHAIN_ID))
}

/**
 * Refuses an endpoint that answers a chain id other than the local Hardhat
 * chain's (31337), before keys derived from Hardhat's public mnemonic are used
 * with it. An endpoint that does not answer passes: nothing can be sent to it.
 */
export async function assertLocalChain(rpcUrl: string): Promise<void> {
  const chainId = await chainIdAt(rpcUrl)
  if (chainId !== undefined && chainId !== HARDHAT_CHAIN_ID) {
    throw new Error(
      `the chain at ${rpcUrl} has chain id ${chainId}: keys derived from Hardhat's public mnemonic are refused ` +
        `outside the local chain (${HARDHAT_CHAIN_ID})`,
    )
  }
}

/** Reads a Hardhat artifact produced by `npm run compile`. */
export function readArtifact(contractName: string): { abi: unknown[]; bytecode: string } {
  const file = path.join(PROJECT_ROOT, 'artifacts', 'contracts', `${contractName}.sol`, `${contractName}.json`)
  if (!existsSync(file)) {
    throw new Error(`artifact ${file} not found: run "npm run compile" at the repository root first`)
  }
  const artifact = JSON.parse(readFileSync(file, 'utf8')) as { abi: unknown[]; bytecode: string }
  return { abi: artifact.abi, bytecode: artifact.bytecode }
}

/** A contract deployment: where it is and what it cost. */
export interface DeploymentReceipt {
  address: string
  txHash: string
  blockNumber: number
  gasUsed: bigint
}

/** Deploys a contract from its ABI and bytecode and waits for the transaction to be mined. */
export async function deployContract(
  deployer: Wallet,
  abi: InterfaceAbi,
  bytecode: string,
  args: readonly unknown[] = [],
): Promise<DeploymentReceipt> {
  const factory = new ContractFactory(abi, bytecode, deployer)
  const contract = await factory.deploy(...args)
  const receipt = await contract.deploymentTransaction()!.wait()
  if (!receipt) throw new Error('the deployment transaction was not mined')
  return {
    address: await contract.getAddress(),
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
  }
}

/** Deploys the ERC-1056 registry from the published `ethr-did-registry` package. */
export async function deployDidRegistry(deployer: Wallet): Promise<string> {
  return (await deployContract(deployer, EthereumDIDRegistry.abi, EthereumDIDRegistry.bytecode)).address
}

/** Deploys `contracts/StatusList.sol`, bound to the ERC-1056 registry at `registry`. */
export async function deployStatusList(deployer: Wallet, registry: string): Promise<string> {
  const { abi, bytecode } = readArtifact('StatusList')
  return (await deployContract(deployer, abi as InterfaceAbi, bytecode, [registry])).address
}

/** Deploys `contracts/TaskAnchor.sol`, bound to the ERC-1056 registry at `registry`. */
export async function deployTaskAnchor(deployer: Wallet, registry: string): Promise<string> {
  const { abi, bytecode } = readArtifact('TaskAnchor')
  return (await deployContract(deployer, abi as InterfaceAbi, bytecode, [registry])).address
}

/** Deploys `contracts/RulingRegistry.sol`, bound to the ERC-1056 registry at `registry`. */
export async function deployRulingRegistry(deployer: Wallet, registry: string): Promise<string> {
  const { abi, bytecode } = readArtifact('RulingRegistry')
  return (await deployContract(deployer, abi as InterfaceAbi, bytecode, [registry])).address
}

/** The contracts of the trust layer. */
export type TrustContractName = 'registry' | 'statusList' | 'taskAnchor' | 'rulingRegistry'

/** The four contracts of the trust layer. */
export interface TrustContracts {
  /** ERC-1056 registry address. */
  registry: string
  /** StatusList contract address. */
  statusList: string
  /** TaskAnchor contract address. */
  taskAnchor: string
  /** RulingRegistry contract address. */
  rulingRegistry: string
  /** One receipt per deployment, e.g. for gas measurements. */
  deployments: Record<TrustContractName, DeploymentReceipt>
}

/**
 * Deploys the ERC-1056 registry, then the StatusList, TaskAnchor and
 * RulingRegistry contracts, all three bound to it, from `deployer`.
 */
export async function deployTrustContracts(deployer: Wallet): Promise<TrustContracts> {
  const registry = await deployContract(deployer, EthereumDIDRegistry.abi, EthereumDIDRegistry.bytecode)
  const bound = async (name: string) => {
    const { abi, bytecode } = readArtifact(name)
    return deployContract(deployer, abi as InterfaceAbi, bytecode, [registry.address])
  }
  const statusList = await bound('StatusList')
  const taskAnchor = await bound('TaskAnchor')
  const rulingRegistry = await bound('RulingRegistry')
  return {
    registry: registry.address,
    statusList: statusList.address,
    taskAnchor: taskAnchor.address,
    rulingRegistry: rulingRegistry.address,
    deployments: { registry, statusList, taskAnchor, rulingRegistry },
  }
}

/** Sends ETH from the deployer to an actor's address so it can pay for its own transactions. */
export async function fundAddress(deployer: Wallet, address: string, amountEth = '1'): Promise<string> {
  const tx = await deployer.sendTransaction({ to: address, value: parseEther(amountEth) })
  await tx.wait()
  return tx.hash
}

export interface ChainSetup extends TrustContracts {
  chain: LocalChain
  deployer: Wallet
  /** Convenience: the network configuration actors need for did:ethr. */
  network: { name: string; chainId: number; rpcUrl: string; registry: string }
  stop(): Promise<void>
}

/** Starts the chain and deploys the four contracts with Hardhat account #0. */
export async function setupLocalChain(options: StartChainOptions = {}): Promise<ChainSetup> {
  const chain = await startLocalChain(options)
  try {
    const deployer = hardhatWallet(chain.rpcUrl)
    const contracts = await deployTrustContracts(deployer)
    return {
      chain,
      deployer,
      ...contracts,
      network: { name: NETWORK_NAME, chainId: chain.chainId, rpcUrl: chain.rpcUrl, registry: contracts.registry },
      async stop() {
        deployer.provider?.destroy()
        await chain.stop()
      },
    }
  } catch (e) {
    await chain.stop()
    throw e
  }
}

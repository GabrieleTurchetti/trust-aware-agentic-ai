/**
 * `npm run trip:chain`: the local chain of the trip planner, a Hardhat node
 * (chain id 31337) that keeps running until Ctrl+C.
 *
 *   npm run trip:chain                  on port 8570
 *   npm run trip:chain -- --port 8575   on another port
 *
 * The chain lives in memory: stopping it erases everything, and the next
 * `npm run trip:setup` starts again from fresh contracts.
 */
import { parseArgs } from 'node:util'
import { startLocalChain } from 'trust-aware-agentic-ai'
import { runMain } from '../world/cli.js'
import { DEMO_CHAIN_PORT } from '../world/deployment.js'

runMain(async () => {
  const { values } = parseArgs({ options: { port: { type: 'string' } } })
  const port = Number(values.port ?? DEMO_CHAIN_PORT)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`invalid port: ${values.port}`)

  const chain = await startLocalChain({ port })
  console.log(`Local chain (Hardhat node) at ${chain.rpcUrl}, chain id ${chain.chainId}.`)
  console.log('Leave it running. In another terminal, deploy the contracts and create the world: npm run trip:setup')
  console.log('Press Ctrl+C to stop it: everything on it is lost.')

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
  await chain.stop()
  console.log('\nLocal chain stopped.')
})

import { defineConfig } from 'hardhat/config'

/**
 * Hardhat is used for two things only:
 *  - compiling the contracts in `contracts/` (`npm run compile`): `StatusList`,
 *    `TaskAnchor` and `RulingRegistry`, with the `IERC1056` interface they share;
 *  - running the local JSON-RPC chain (`hardhat node`), which the tests and
 *    the examples start and stop by themselves (see `src/chain.ts`).
 *
 * The ERC-1056 registry is not compiled here: its artifact comes from the
 * published `ethr-did-registry` package.
 */
export default defineConfig({
  solidity: '0.8.28',
})

/**
 * `npm run trip:baseline`: the same agents and the same assistant with the
 * trust layer switched off: no signed cards, no presentations, no scores, no
 * mandate, no delegations, no log. The assistant books the cheapest offers,
 * those of Flight Agent B and Hotel Agent B. The comparison for the
 * evaluation.
 *
 *   npm run trip:baseline [-- --llm gemini] [-- --standalone]
 */
import { LogLevel, setLogLevel } from '@google/adk'
import { isMain, runMain } from '../world/cli.js'
import { tripCommand } from './cli.js'

if (isMain(import.meta.url)) {
  setLogLevel(LogLevel.WARN)
  runMain(async () => {
    await tripCommand(false)
  })
}

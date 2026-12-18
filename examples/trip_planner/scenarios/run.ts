/**
 * `npm run trip:run`: Alice's trip with the trust layer, on the chain of
 * `npm run trip:chain` and the world of `npm run trip:setup`.
 *
 *   npm run trip:run                          Alice answers and confirms her mandate in the terminal
 *   npm run trip:run -- --yes                 the mandate is approved without asking
 *   npm run trip:run -- --request "<text>"    another request of Alice's
 *   npm run trip:run -- --answer hotel.cap=450   Alice's answer to a question of the assistant
 *   npm run trip:run -- --level hotel=medium  a change of level before she signs (a lowering is confirmed with --yes)
 *   npm run trip:run -- --llm gemini          Gemini instead of the rule-based stand-ins
 *   npm run trip:run -- --standalone          on a temporary chain and world
 */
import { LogLevel, setLogLevel } from '@google/adk'
import { isMain, runMain } from '../world/cli.js'
import { tripCommand } from './cli.js'

if (isMain(import.meta.url)) {
  // ADK logs at INFO level by default; its warnings and errors are enough here.
  setLogLevel(LogLevel.WARN)
  runMain(async () => {
    await tripCommand(true)
  })
}

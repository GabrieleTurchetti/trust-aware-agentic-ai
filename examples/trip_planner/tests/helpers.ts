/**
 * Fixtures shared by the tests of the trip planner.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AgentId } from '../world/cast.js'

/**
 * Chain ports of the test files: 8571 and up, apart from the demo's 8570, so
 * that the tests can run while `npm run trip:chain` is running.
 */
export const TEST_CHAIN_PORTS = {
  setup: 8571,
  trust: 8572,
  mandate: 8573,
  run: 8574,
  dispute: 8575,
} as const

/**
 * Agent ports of the test files: 9411 and up, ten per file, apart from the
 * demo's 9401 to 9407.
 */
export const TEST_AGENT_PORTS = {
  setup: agentPorts(9411),
  trust: agentPorts(9421),
  mandate: agentPorts(9431),
  run: agentPorts(9441),
  dispute: agentPorts(9451),
} as const

/** Port of the issuers' web of each test file: the last of its ten ports. */
export const TEST_ISSUERS_WEB_PORTS = {
  setup: 9419,
  trust: 9429,
  mandate: 9439,
  run: 9449,
  dispute: 9459,
} as const

function agentPorts(first: number): Record<AgentId, number> {
  return {
    flight: first,
    hotel: first + 1,
    currency: first + 2,
    tours: first + 3,
    'flight-b': first + 4,
    'hotel-b': first + 5,
    'hotel-c': first + 6,
  }
}

export function tempDir(prefix: string): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), `trip-planner-${prefix}-`))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

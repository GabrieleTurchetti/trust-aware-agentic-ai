/**
 * Fixtures shared by the tests of the trip planner.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Chain ports of the test files: 8571 and up, apart from the demo's 8570, so
 * that the tests can run while `npm run trip:chain` is running.
 */
export const TEST_CHAIN_PORTS = {
  setup: 8571,
} as const

export function tempDir(prefix: string): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), `trip-planner-${prefix}-`))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

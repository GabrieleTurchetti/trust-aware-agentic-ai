/**
 * Small helpers shared by the command-line entry points of the example.
 */
import { pathToFileURL } from 'node:url'

/** `true` when the module at `moduleUrl` is the script node was started with. */
export function isMain(moduleUrl: string): boolean {
  const script = process.argv[1]
  return script !== undefined && moduleUrl === pathToFileURL(script).href
}

/** Runs a command's main function: prints an error without a stack trace for expected failures, and sets the exit code. */
export function runMain(main: () => Promise<void>): void {
  main().catch((e: unknown) => {
    console.error(`\n${e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = 1
  })
}

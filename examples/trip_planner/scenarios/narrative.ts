/**
 * The narrative of a run: headings and steps, with the DIDs of the world
 * replaced by the names of the actors, so that it reads as a story.
 */
import type { Narrator } from '../assistant/planner.js'
import { nameOfDid } from '../world/cast.js'
import type { Deployment } from '../world/deployment.js'

const DID = /did:ethr:(?:[\w-]+:)?0x[0-9a-fA-F]{40,66}/g

/** A line with every known DID replaced by its actor's name. */
export function withNames(deployment: Pick<Deployment, 'dids'>, line: string): string {
  return line.replace(DID, (did) => nameOfDid(deployment.dids, did))
}

/** Prints to the console. */
export function consoleNarrator(deployment: Pick<Deployment, 'dids'>): Narrator {
  return {
    heading: (title) => console.log(`\n== ${title} ==`),
    step: (line) => console.log(withNames(deployment, line)),
  }
}

/** Keeps the lines, e.g. for a test. */
export function collectingNarrator(deployment: Pick<Deployment, 'dids'>): Narrator & { lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    heading: (title) => lines.push(`== ${title} ==`),
    step: (line) => lines.push(withNames(deployment, line)),
  }
}

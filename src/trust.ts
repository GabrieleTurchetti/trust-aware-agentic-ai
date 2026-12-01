/**
 * The Web of Trust: whether a verifier trusts the issuer of a credential.
 *
 * A cryptographically valid credential is not enough: its issuer must be
 * trusted for the skill. Each verifier has its own policy:
 *
 * - **anchors**: issuers it trusts directly, each for some skills. An anchor
 *   scores 1 within its skills;
 * - **endorsements**: credentials in which an issuer vouches for another, for
 *   some skills, with a weight (endorsements.ts). They are the edges of a
 *   graph whose paths start at the anchors.
 *
 * The score of an issuer for a skill, as seen by the verifier:
 *
 * 1. along a path from an anchor, weights multiply; a path has at most
 *    `maxHops` endorsements (default 3);
 * 2. only endorsements that verify, cover the skill, are within their
 *    validity period and are not revoked count. From each endorser, for the
 *    skill, only its most recent endorsement of the issuer counts: if that one
 *    is expired or revoked the edge is absent, and an older one never comes
 *    back. Supersession is per skill: a newer endorsement that leaves out a
 *    skill leaves the older one in force for that skill;
 * 3. independent paths combine as 1 − Π(1 − p). Paths through the same issuer
 *    count once: take the best path, remove its intermediate issuers and its
 *    edges, repeat. Anchors are path starts and are never removed;
 * 4. the score comes with the paths used.
 *
 * The verifier walks the graph backwards from the issuer, reading at most
 * `maxEndorsementsPerIssuer` endorsements of each issuer and the lists of at
 * most `maxIssuersVisited` issuers, so a large or malicious list cannot stall
 * it. What lies beyond a cap is ignored and the walk is marked truncated: a
 * cap can only lower a score.
 *
 * Agent score = issuer score × behaviour factor; the factor halves for each
 * dispute proven against the agent in the last 365 days (both configurable).
 * The agent is accepted when its score reaches the threshold of the risk of
 * the action: quotes, bookings, bookings above a high-value amount.
 *
 * A fixed list of trusted issuers is the special case with anchors and no
 * endorsements ({@link fixedListPolicy}).
 */
import type { DIDDocument } from '@veramo/core-types'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { type Endorsement, type EndorsementListing, type EndorsementSource, verifyEndorsementSignature } from './endorsements.js'
import { resolveDidDocument } from './identity.js'
import { REASON, type StatusChecker, type TrustEvaluation, type TrustEvaluator } from './verification.js'

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/** An issuer the verifier trusts directly, for some skills. */
export interface TrustAnchor {
  did: string
  skills: readonly string[]
}

export interface WalkLimits {
  /** Endorsements read from the list of one issuer (default 50). */
  maxEndorsementsPerIssuer: number
  /** Issuers whose list of endorsements is read, in one walk (default 200). */
  maxIssuersVisited: number
}

export const DEFAULT_WALK_LIMITS: Readonly<WalkLimits> = { maxEndorsementsPerIssuer: 50, maxIssuersVisited: 200 }
export const DEFAULT_MAX_HOPS = 3

export interface TrustPolicy {
  anchors: readonly TrustAnchor[]
  /** Longest path, in endorsements (default 3). */
  maxHops?: number
  /** Where endorsements are found; without a source only the anchors are trusted. */
  endorsements?: EndorsementSource
  limits?: Partial<WalkLimits>
}

/** A fixed list of trusted issuers: anchors and no endorsements. */
export function fixedListPolicy(trusted: readonly TrustAnchor[]): TrustPolicy {
  return { anchors: trusted }
}

// ---------------------------------------------------------------------------
// Paths and scores (pure)
// ---------------------------------------------------------------------------

/** A verified edge of the graph: `endorser` vouches for `endorsed`, for the skill being scored. */
export interface TrustEdge {
  endorser: string
  endorsed: string
  weight: number
  /** Hash of the endorsement credential (endorsements.ts, `jwtHash`). */
  credential?: string
}

/** A path from an anchor to the scored issuer. */
export interface TrustPath {
  /** Anchor first, scored issuer last. */
  issuers: string[]
  /** The weight of each endorsement along the path. */
  weights: number[]
  /** Product of the weights. */
  score: number
}

const EPSILON = 1e-12

/** Rounds a score to 6 decimals, for stable reports and comparisons. */
export function roundScore(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

function betterPath(a: TrustPath, b: TrustPath): boolean {
  if (a.score > b.score + EPSILON) return true
  if (a.score < b.score - EPSILON) return false
  if (a.issuers.length !== b.issuers.length) return a.issuers.length < b.issuers.length
  return a.issuers.join('\n') < b.issuers.join('\n')
}

const edgeKey = (endorser: string, endorsed: string) => `${endorser}\n${endorsed}`

/**
 * The independent paths from `anchors` to `target`, best first: the best path
 * (highest product; then fewest hops; then by name), then the best path once
 * its intermediate issuers and its edges are removed, and so on.
 */
export function independentTrustPaths(
  edges: readonly TrustEdge[],
  anchors: ReadonlySet<string> | readonly string[],
  target: string,
  maxHops: number = DEFAULT_MAX_HOPS,
): TrustPath[] {
  const anchorSet = anchors instanceof Set ? anchors : new Set(anchors as readonly string[])
  if (anchorSet.has(target)) return [{ issuers: [target], weights: [], score: 1 }]
  const into = new Map<string, TrustEdge[]>()
  for (const edge of [...edges].sort((a, b) => edgeKey(a.endorser, a.endorsed).localeCompare(edgeKey(b.endorser, b.endorsed)))) {
    if (edge.endorser === edge.endorsed) continue
    const list = into.get(edge.endorsed) ?? []
    if (!list.some((e) => e.endorser === edge.endorser)) list.push(edge)
    into.set(edge.endorsed, list)
  }
  const removedNodes = new Set<string>()
  const removedEdges = new Set<string>()

  const bestPath = (): TrustPath | undefined => {
    let best: TrustPath | undefined
    const path = [target]
    const weights: number[] = []
    const visit = (node: string, product: number) => {
      for (const edge of into.get(node) ?? []) {
        const from = edge.endorser
        if (removedEdges.has(edgeKey(from, node)) || removedNodes.has(from) || path.includes(from)) continue
        path.push(from)
        weights.push(edge.weight)
        if (anchorSet.has(from)) {
          const candidate: TrustPath = { issuers: [...path].reverse(), weights: [...weights].reverse(), score: product * edge.weight }
          if (!best || betterPath(candidate, best)) best = candidate
        } else if (path.length - 1 < maxHops) {
          visit(from, product * edge.weight)
        }
        path.pop()
        weights.pop()
      }
    }
    visit(target, 1)
    return best
  }

  const paths: TrustPath[] = []
  for (let best = bestPath(); best; best = bestPath()) {
    paths.push({ ...best, score: roundScore(best.score) })
    for (const issuer of best.issuers.slice(1, -1)) removedNodes.add(issuer)
    for (let i = 0; i + 1 < best.issuers.length; i++) removedEdges.add(edgeKey(best.issuers[i]!, best.issuers[i + 1]!))
  }
  return paths
}

/** Independent paths combine as 1 − Π(1 − p). */
export function combinePathScores(paths: readonly TrustPath[]): number {
  return roundScore(1 - paths.reduce((rest, path) => rest * (1 - path.score), 1))
}

/** A path for people: `A → B → C (0.9 × 0.8 = 0.72)`. */
export function describeTrustPath(path: TrustPath, nameOf: (did: string) => string = (did) => did): string {
  const names = path.issuers.map(nameOf).join(' → ')
  if (path.weights.length === 0) return `${names} (anchor)`
  if (path.weights.length === 1) return `${names} (${path.score})`
  return `${names} (${path.weights.join(' × ')} = ${path.score})`
}

// ---------------------------------------------------------------------------
// The walk, with verification
// ---------------------------------------------------------------------------

/** An endorsement that did not become an edge, and why. */
export interface IgnoredEndorsement {
  /** The issuer whose list contained it. */
  endorsed: string
  endorser?: string
  credential?: string
  reason: string
}

/** The score of an issuer for a skill, with how it was obtained. */
export interface IssuerScore {
  issuer: string
  skill: string
  /** 0 to 1, rounded to 6 decimals. */
  score: number
  /** The issuer is an anchor of the policy for the skill. */
  anchor: boolean
  /** The independent paths that make the score, best first. */
  paths: TrustPath[]
  /** Every verified edge the walk found. */
  edges: TrustEdge[]
  ignored: IgnoredEndorsement[]
  /** Problems with the sources, e.g. an unreachable list. */
  problems: string[]
  /** What a cap cut short; empty when the walk was complete. */
  truncated: string[]
  /** Issuers whose list of endorsements was read. */
  visited: number
  durationMs: number
}

export interface WebOfTrustOptions {
  /** Reads the status bits of endorsements; without it, endorsements with a status entry are ignored. */
  statusChecker?: StatusChecker
  /** Clock, for tests. */
  now?: () => number
}

type Signed = Awaited<ReturnType<typeof verifyEndorsementSignature>>

/**
 * The Web of Trust as seen by one verifier, with its policy. It caches what
 * it fetches and verifies (lists, signatures, status bits, DID documents)
 * for its lifetime: create a new one, or call {@link clearCache}, to see a
 * revocation made since.
 */
export class WebOfTrust {
  private readonly listings = new Map<string, Promise<EndorsementListing>>()
  private readonly signatures = new Map<string, Promise<Signed>>()
  private readonly statuses = new Map<string, Promise<string | undefined>>()
  private readonly documents = new Map<string, Promise<DIDDocument>>()

  constructor(
    private readonly verifier: Actor,
    readonly policy: TrustPolicy,
    private readonly options: WebOfTrustOptions = {},
  ) {}

  clearCache(): void {
    this.listings.clear()
    this.signatures.clear()
    this.statuses.clear()
    this.documents.clear()
  }

  /** The anchors of the policy for `skill`. */
  anchorsFor(skill: string): Set<string> {
    return new Set(this.policy.anchors.filter((a) => a.skills.includes(skill)).map((a) => a.did))
  }

  /** The score of `issuer` for `skill`, with its paths. */
  async scoreIssuer(issuer: string, skill: string): Promise<IssuerScore> {
    const start = performance.now()
    const anchors = this.anchorsFor(skill)
    const maxHops = this.policy.maxHops ?? DEFAULT_MAX_HOPS
    const limits = { ...DEFAULT_WALK_LIMITS, ...this.policy.limits }
    const result: Omit<IssuerScore, 'score' | 'paths' | 'durationMs'> = {
      issuer,
      skill,
      anchor: anchors.has(issuer),
      edges: [],
      ignored: [],
      problems: [],
      truncated: [],
      visited: 0,
    }
    const finish = (paths: TrustPath[]): IssuerScore => ({
      ...result,
      score: combinePathScores(paths),
      paths,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    })
    if (result.anchor) return finish([{ issuers: [issuer], weights: [], score: 1 }])
    const source = this.policy.endorsements
    if (!source) return finish([])

    // Breadth-first, backwards from the issuer: the endorsers of the issuer are
    // one hop away, theirs two hops, and so on. Anchors end a path.
    const seen = new Set([issuer])
    let frontier = [issuer]
    walk: for (let depth = 0; depth < maxHops && frontier.length > 0; depth++) {
      const next: string[] = []
      for (const endorsed of frontier) {
        if (result.visited >= limits.maxIssuersVisited) {
          result.truncated.push(`stopped after reading the endorsements of ${result.visited} issuers`)
          break walk
        }
        result.visited++
        for (const edge of await this.edgesInto(endorsed, skill, limits, source, result)) {
          result.edges.push(edge)
          if (!anchors.has(edge.endorser) && !seen.has(edge.endorser)) {
            seen.add(edge.endorser)
            next.push(edge.endorser)
          }
        }
      }
      frontier = next
    }
    return finish(independentTrustPaths(result.edges, anchors, issuer, maxHops))
  }

  /** The verified edges into `endorsed` for `skill`: one per endorser at most. */
  private async edgesInto(
    endorsed: string,
    skill: string,
    limits: WalkLimits,
    source: EndorsementSource,
    sink: Pick<IssuerScore, 'ignored' | 'problems' | 'truncated'>,
  ): Promise<TrustEdge[]> {
    let listing = this.listings.get(endorsed)
    if (!listing) {
      listing = source.endorsementsOf(endorsed).catch((e: unknown) => ({
        endorsements: [],
        problems: [`endorsements unavailable: ${(e as Error).message}`],
      }))
      this.listings.set(endorsed, listing)
    }
    const { endorsements, problems = [] } = await listing
    sink.problems.push(...problems.map((p) => `${endorsed}: ${p}`))
    const unique = [...new Set(endorsements)]
    if (unique.length > limits.maxEndorsementsPerIssuer) {
      sink.truncated.push(`read ${limits.maxEndorsementsPerIssuer} of the ${unique.length} endorsements of ${endorsed}`)
    }

    // The most recent correctly signed endorsement of each endorser that covers the skill.
    const latest = new Map<string, Endorsement>()
    for (const jwt of unique.slice(0, limits.maxEndorsementsPerIssuer)) {
      const signed = await this.signature(jwt)
      if (!signed.ok) {
        sink.ignored.push({ endorsed, reason: signed.reason })
        continue
      }
      const e = signed.endorsement
      const ignore = (reason: string) => sink.ignored.push({ endorsed, endorser: e.endorser, credential: e.hash, reason })
      if (e.endorsed !== endorsed) {
        ignore(`endorses ${e.endorsed}, not this issuer`)
      } else if (!e.scope.includes(skill)) {
        ignore(`scope does not cover ${skill}`)
      } else {
        const current = latest.get(e.endorser)
        const newer = !current || e.issuedAt > current.issuedAt || (e.issuedAt === current.issuedAt && e.hash < current.hash)
        if (newer) {
          if (current) sink.ignored.push({ endorsed, endorser: current.endorser, credential: current.hash, reason: 'superseded by a more recent endorsement' })
          latest.set(e.endorser, e)
        } else {
          ignore('superseded by a more recent endorsement')
        }
      }
    }

    // That endorsement counts only if it is valid now and not revoked.
    const edges: TrustEdge[] = []
    const now = (this.options.now ?? Date.now)()
    for (const e of latest.values()) {
      const ignore = (reason: string) => sink.ignored.push({ endorsed, endorser: e.endorser, credential: e.hash, reason })
      if (now < e.issuedAt) {
        ignore('endorsement not yet valid')
        continue
      }
      if (e.expiresAt !== undefined && now >= e.expiresAt) {
        ignore('expired endorsement')
        continue
      }
      const status = await this.status(e)
      if (status) {
        ignore(status)
        continue
      }
      edges.push({ endorser: e.endorser, endorsed, weight: e.weight, credential: e.hash })
    }
    return edges.sort((a, b) => a.endorser.localeCompare(b.endorser))
  }

  private signature(jwt: string): Promise<Signed> {
    let signed = this.signatures.get(jwt)
    if (!signed) {
      signed = verifyEndorsementSignature(this.verifier, jwt)
      this.signatures.set(jwt, signed)
    }
    return signed
  }

  /** `undefined` when the endorsement is not revoked; otherwise why it does not count. */
  private status(e: Endorsement): Promise<string | undefined> {
    let status = this.statuses.get(e.hash)
    if (!status) {
      status = (async () => {
        if (!e.credential.credentialStatus) return undefined
        const checker = this.options.statusChecker
        if (!checker) return REASON.statusUnavailable
        try {
          const result = await checker(e.credential, await this.document(e.endorser))
          return result.revoked ? 'revoked endorsement' : undefined
        } catch {
          return REASON.statusUnavailable
        }
      })()
      this.statuses.set(e.hash, status)
    }
    return status
  }

  private document(did: string): Promise<DIDDocument> {
    let document = this.documents.get(did)
    if (!document) {
      document = resolveDidDocument(this.verifier, did)
      document.catch(() => this.documents.delete(did))
      this.documents.set(did, document)
    }
    return document
  }
}

// ---------------------------------------------------------------------------
// Thresholds by risk
// ---------------------------------------------------------------------------

export interface Money {
  amount: number
  /** ISO 4217 code, e.g. `EUR`. */
  currency: string
}

/** The trust an agent needs, by the risk of the action. */
export interface TrustThresholds {
  /** Actions that spend nothing, e.g. quotes. */
  quote: number
  /** Bookings up to `highValueAbove`. */
  booking: number
  /** Bookings above `highValueAbove`. */
  highValue: number
  highValueAbove: Money
}

export const DEFAULT_TRUST_THRESHOLDS: Readonly<TrustThresholds> = {
  quote: 0.5,
  booking: 0.7,
  highValue: 0.85,
  highValueAbove: { amount: 500, currency: 'EUR' },
}

/** The risk of what the verifier is about to ask the agent. */
export type ActionRisk = { kind: 'quote' } | { kind: 'booking'; amount: Money }

export type RiskLevel = 'quote' | 'booking' | 'high value'

/**
 * The threshold for an action: quotes; bookings; bookings above the
 * high-value amount. An amount in another currency than the high-value one
 * cannot be compared, so it counts as high value.
 */
export function thresholdFor(thresholds: TrustThresholds, risk: ActionRisk): { threshold: number; level: RiskLevel } {
  if (risk.kind === 'quote') return { threshold: thresholds.quote, level: 'quote' }
  const { highValueAbove } = thresholds
  if (risk.amount.currency !== highValueAbove.currency || risk.amount.amount > highValueAbove.amount) {
    return { threshold: thresholds.highValue, level: 'high value' }
  }
  return { threshold: thresholds.booking, level: 'booking' }
}

/**
 * Thresholds that are at least as strict as `base`: each minimum can only go
 * up, the high-value amount only down. Used when a verifier adds its own
 * policy to the thresholds of a mandate: it may raise them, never lower them.
 */
export function raiseThresholds(base: TrustThresholds, stricter: Partial<TrustThresholds>): TrustThresholds {
  const above = stricter.highValueAbove
  return {
    quote: Math.max(base.quote, stricter.quote ?? 0),
    booking: Math.max(base.booking, stricter.booking ?? 0),
    highValue: Math.max(base.highValue, stricter.highValue ?? 0),
    highValueAbove:
      above && above.currency === base.highValueAbove.currency && above.amount < base.highValueAbove.amount
        ? { ...above }
        : { ...base.highValueAbove },
  }
}

// ---------------------------------------------------------------------------
// Behaviour factor
// ---------------------------------------------------------------------------

export interface BehaviourPolicy {
  /** Multiplier per proven dispute (default 0.5). */
  factor: number
  /** How long a proven dispute counts, in days (default 365). */
  windowDays: number
}

export const DEFAULT_BEHAVIOUR_POLICY: Readonly<BehaviourPolicy> = { factor: 0.5, windowDays: 365 }

/** factor^n, where n counts the rulings issued in the last `windowDays` (times in ms). */
export function behaviourFactor(
  rulingTimes: readonly number[],
  policy: BehaviourPolicy = DEFAULT_BEHAVIOUR_POLICY,
  now: number = Date.now(),
): number {
  const since = now - policy.windowDays * 24 * 3600 * 1000
  const counted = rulingTimes.filter((t) => t > since && t <= now).length
  return roundScore(policy.factor ** counted)
}

/** What a verifier knows about an agent's behaviour. */
export interface BehaviourRecord {
  /** 1 when nothing was proven against the agent. */
  factor: number
  /** Rulings that count, for the record. */
  rulings: Array<{ id: string; issuedAt: number }>
}

/** Looks up the behaviour record of an agent, e.g. from the rulings the verifier holds. */
export type BehaviourSource = (agent: string) => Promise<BehaviourRecord>

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export interface TrustEvaluatorOptions {
  /** Minimum agent score, e.g. from {@link thresholdFor}. */
  threshold: number
  behaviour?: BehaviourSource
}

/**
 * A {@link TrustEvaluator} for `verifyPresentation`: the issuer's score in the
 * verifier's Web of Trust, times the agent's behaviour factor, against the
 * threshold. Reasons: `accepted`, `no trust path` (issuer score 0), `trust
 * score below threshold`.
 */
export function trustEvaluator(web: WebOfTrust, options: TrustEvaluatorOptions): TrustEvaluator {
  return async ({ holder, issuer, skill }): Promise<TrustEvaluation> => {
    const issuerScore = await web.scoreIssuer(issuer, skill)
    const behaviour = options.behaviour ? await options.behaviour(holder) : { factor: 1, rulings: [] }
    const score = roundScore(issuerScore.score * behaviour.factor)
    const ok = score + EPSILON >= options.threshold
    return {
      ok,
      reason: ok ? REASON.accepted : issuerScore.score === 0 ? REASON.noTrustPath : REASON.belowThreshold,
      score,
      details: {
        issuer,
        skill,
        issuerScore: issuerScore.score,
        anchor: issuerScore.anchor,
        behaviourFactor: behaviour.factor,
        rulings: behaviour.rulings,
        score,
        threshold: options.threshold,
        paths: issuerScore.paths,
        ...(issuerScore.truncated.length > 0 ? { truncated: issuerScore.truncated } : {}),
        scoringMs: issuerScore.durationMs,
      },
    }
  }
}

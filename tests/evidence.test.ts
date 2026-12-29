/**
 * The audit of a booking on a local chain: evidence built from the
 * assistant's log, and verified by a third party that holds no key. Every
 * bundle comes from a whole booking, from Alice's mandate to the anchor.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it, mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  type ActionSchemas,
  type Actor,
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  type AgentCardLike,
  anchorTask,
  buildEvidence,
  type BuildEvidenceOptions,
  type ChainSetup,
  type ConstraintSet,
  createActor,
  credentialJwt,
  type DelegationInput,
  ethereumAddressOf,
  type EvidenceBundle,
  evidenceReport,
  fundAddress,
  issueDelegation,
  jwtHash,
  JWT_CREDENTIAL_FORMAT,
  leafHash,
  newSalt,
  proveNested,
  randomTaskId,
  REASON,
  recordEntry,
  saltedHash,
  setupLocalChain,
  signAgentCard,
  signCosignature,
  signJws,
  signRecord,
  signSubtreeRoot,
  signTaskRequest,
  StatusListIssuer,
  type TaskAnchorLocation,
  TaskLog,
  taskTree,
  type VerifiableCredential,
  verifyEvidence,
  withSsiExtension,
} from 'trust-aware-agentic-ai'
import { changeOwner, closeActors, createActors, jwtPayload, tamperJwt, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const eur = (amount: number) => ({ amount, currency: 'EUR' })
const YEAR = 365 * 24 * 3600 * 1000

/** The rules the hotels publish in their Agent Cards. */
const SCHEMAS: ActionSchemas = {
  'hotel.reserve': {
    constraints: {
      city: { rule: 'equal', type: 'string' },
      offer: { rule: 'equal', type: 'string' },
      maxAmount: { rule: 'max', type: 'money' },
    },
  },
}
/** Alice's mandate for a hotel, and the one booking she approves under it. */
const MANDATE = { city: 'London', maxAmount: eur(450) }
const APPROVED = { city: 'London', offer: 'hotel-1', maxAmount: eur(390) }
const CONFIRMATION = { status: 'confirmed', offer: 'hotel-1', price: eur(390) }

const NAMES = ['alice', 'assistant', 'hotel', 'riverside', 'mallory'] as const
type Name = (typeof NAMES)[number]

/** What a verification finds: the checks that fail, with their reasons. */
type Failures = Array<[check: string, reason: string]>

describe('the evidence of a booking, on a local chain', { timeout: 180_000 }, () => {
  const data = tempDir('evidence')
  let setup: ChainSetup | undefined
  let a: Record<Name, TestActor>
  let auditor: Actor | undefined
  let location: TaskAnchorLocation
  const cards: Partial<Record<Name, AgentCardLike>> = {}
  /** The booking most tests start from: Alice approved it under her mandate. */
  let d0: VerifiableCredential
  let approval: VerifiableCredential
  let booking: Awaited<ReturnType<typeof book>>
  let bundle: EvidenceBundle

  const did = (name: Name) => a[name].id.did

  /** Alice's mandate to her assistant for a hotel: the root of a chain. */
  const mandate = (overrides: Partial<DelegationInput> = {}) =>
    issueDelegation(a.alice.actor, {
      issuer: did('alice'),
      subject: did('assistant'),
      onBehalfOf: did('alice'),
      actions: ['hotel.reserve'],
      constraints: MANDATE,
      ...overrides,
    })

  /** Alice's approval of one booking: a root that names the mandate it narrows. */
  const approve = (narrowed: VerifiableCredential | string, overrides: Partial<DelegationInput> = {}) =>
    mandate({ constraints: APPROVED, terms: { narrows: jwtHash(credentialJwt(narrowed)) }, ...overrides })

  interface BookingOptions {
    /** The mandate that `root` narrows, if any. */
    narrowed?: VerifiableCredential | string
    agent?: 'hotel' | 'riverside'
    /** What the assistant delegates to the hotel, and what it asks for. */
    delegated?: ConstraintSet
    asked?: ConstraintSet
    /** The request that the confirmation says it answers, if not the booking's own. */
    answering?: string
    /** Runs once the root is co-signed, before it is anchored. */
    beforeAnchor?: () => Promise<void>
  }

  /** A task with a quote and a booking under `root`, logged, closed, co-signed and anchored. */
  async function book(root: VerifiableCredential | string, options: BookingOptions = {}) {
    const { narrowed, agent = 'hotel', delegated = APPROVED, asked = delegated, answering, beforeAnchor } = options
    const { actor, id } = a[agent]
    const taskId = randomTaskId()
    const log = new TaskLog()
    const note = (step: string, payload: unknown) => recordEntry(a.assistant.actor, a.assistant.id, log, { taskId, step, payload })
    /** The assistant asks, the hotel answers; returns the leaf hash of the answer. */
    const ask = async (seq: number, step: string, content: unknown, reply: unknown, delegations?: string[], answered?: string) => {
      const { request, salt } = await signTaskRequest(a.assistant.actor, a.assistant.id, {
        audience: did(agent),
        nonce: 'n',
        messageId: `${step}-${seq}`,
        content,
        taskId,
        seq,
        step,
        ...(delegations ? { delegations } : {}),
      })
      log.record(request, { payload: content, salt })
      const answerSalt = newSalt()
      const answer = await signRecord(actor, id, {
        kind: 'response',
        aud: did('assistant'),
        taskId,
        seq,
        step,
        payloadHash: saltedHash(reply, answerSalt),
        inReplyTo: leafHash(answered ?? request),
      })
      return log.record(answer, { payload: reply, salt: answerSalt }).hash
    }

    if (narrowed) await note('mandate', { mandate: credentialJwt(narrowed) })
    await note('approval', { approval: credentialJwt(root) })
    const quote = await ask(1, 'quote', [{ kind: 'text', text: 'two nights in London?' }], { offer: 'hotel-1', price: eur(390) })
    const d1 = await issueDelegation(a.assistant.actor, {
      issuer: did('assistant'),
      subject: did(agent),
      onBehalfOf: did('alice'),
      actions: ['hotel.reserve'],
      constraints: delegated,
      parent: root,
      taskId,
    })
    await note('delegation', { delegation: credentialJwt(d1), card: cards[agent] })
    const content = [{ kind: 'data', data: { action: 'hotel.reserve', constraints: asked } }]
    const confirmation = await ask(2, 'booking', content, CONFIRMATION, [credentialJwt(root), credentialJwt(d1)], answering)

    await signSubtreeRoot(actor, id, log, taskId, did('assistant'))
    const { root: taskRoot, size } = taskTree(log, taskId, did('assistant'))
    const cosignature = await signCosignature(actor, id, { taskId, root: taskRoot, size })
    await beforeAnchor?.()
    await anchorTask(a.assistant.actor, a.assistant.id, location, {
      taskId,
      root: taskRoot,
      size,
      outcomes: [{ did: did(agent), status: 'signed', reason: REASON.cosigned, cosignature, durationMs: 0 }],
      log,
    })
    /** The evidence of an answer, by default the confirmation. */
    const evidence = (overrides: Partial<BuildEvidenceOptions> = {}) =>
      buildEvidence(a.assistant.actor, log, { taskId, coordinator: did('assistant'), server: did(agent), leaf: confirmation, anchor: location, ...overrides })
    return { taskId, log, root: taskRoot, quote, confirmation, evidence }
  }

  /** The auditor receives the bundle as JSON, and checks it against the chain. */
  const audit = (evidence: unknown) => verifyEvidence(auditor!, JSON.parse(JSON.stringify(evidence)), { anchor: location })
  const failures = async (evidence: unknown): Promise<Failures> =>
    (await audit(evidence)).checks.flatMap((c): Failures => (c.ok ? [] : [[c.check, c.reason!]]))
  /** What the report says of one check. */
  const detailOf = async (evidence: unknown, check: string) => (await audit(evidence)).checks.find((c) => c.check === check)?.detail ?? ''

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.evidence })
    location = { chainId: setup.network.chainId, address: setup.taskAnchor }
    a = await createActors(NAMES, data.dir, setup.network)
    auditor = await createActor({ name: 'auditor', dataDir: data.dir, ethr: setup.network })
    for (const name of ['alice', 'assistant', 'hotel', 'riverside'] as const) await fundAddress(setup.deployer, ethereumAddressOf(a[name].id))
    for (const name of ['hotel', 'riverside'] as const) {
      const { actor, id } = a[name]
      await addServiceEndpoint(actor, id.did, { id: `${id.did}#agent-card`, type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint: `http://localhost/${name}/agent-card.json` })
      const card = { name, description: 'Rooms in London', version: '1.0.0', url: `http://localhost/${name}`, skills: [], capabilities: {} }
      cards[name] = await signAgentCard(
        actor,
        id,
        withSsiExtension(card, {
          did: id.did,
          credentialFormats: [JWT_CREDENTIAL_FORMAT],
          attestedSkills: [],
          callerRequirements: { signedRequests: true, delegatedActions: ['hotel.reserve'], delegationFormats: [JWT_CREDENTIAL_FORMAT], maxDelegationDepth: 2 },
          actions: SCHEMAS,
        }),
      )
    }
    d0 = await mandate()
    approval = await approve(d0)
    booking = await book(approval, { narrowed: d0 })
    bundle = await booking.evidence()
  })

  after(async () => {
    await auditor?.close()
    if (a) await closeActors(a)
    await setup?.stop()
    data.cleanup()
  })

  describe('that verifies', () => {
    it('proves a confirmation, from the anchored root to the mandate it was made under', async () => {
      const verified = await audit(bundle)
      assert.equal(verified.ok, true, JSON.stringify(verified.checks))
      assert.equal(verified.reason, REASON.evidenceVerified)
      assert.deepEqual(verified.checks.map((c) => c.check), [
        'bundle',
        'anchor',
        'signer document',
        'signed message',
        'payload',
        'subtree root',
        'inclusion proof',
        'co-signature',
        'request',
        'agent card',
        'delegation chain',
        'approval',
      ])
      assert.equal(verified.claims?.iss, did('hotel'))
      assert.deepEqual(verified.payload, CONFIRMATION)
      assert.equal(verified.anchor?.root, booking.root)
      assert.deepEqual(verified.revealed, {
        payloads: 2,
        hashes: bundle.proof.inner.path.length + bundle.proof.outer.path.length,
        conversationLeaves: 4,
        taskLeaves: 4,
      })
      const report = evidenceReport(verified)
      assert.equal(report.length, 13)
      assert.ok(report.slice(0, -1).every((line) => line.startsWith('✓ ')), report.join('\n'))
      assert.equal(report.at(-1), 'Verified: all 12 checks passed.')
      assert.equal((await auditor!.agent.didManagerFind()).length, 0, 'the auditor holds no key')
    })

    it('proves a booking made under the mandate itself, without an approval of its own', async () => {
      const { evidence } = await book(d0, { delegated: { ...MANDATE, maxAmount: eur(420) } })
      const direct = await evidence()
      assert.equal(direct.mandate, undefined)
      const verified = await audit(direct)
      assert.equal(verified.ok, true, JSON.stringify(verified.checks))
      assert.equal(verified.checks.at(-1)?.check, 'delegation chain')
    })

    it('proves an answer to a request that needs no delegation, such as a quote', async () => {
      const quote = await booking.evidence({ leaf: booking.quote })
      assert.deepEqual([quote.delegations, quote.mandate, quote.card], [undefined, undefined, undefined])
      const verified = await audit(quote)
      assert.equal(verified.ok, true, JSON.stringify(verified.checks))
      assert.equal(verified.checks.at(-1)?.check, 'request')
    })

    it('verifies years later, when the delegations have expired and the mandate is revoked', async () => {
      const list = new StatusListIssuer(a.alice.actor, a.alice.id, { chainId: setup!.network.chainId, address: setup!.statusList })
      const index = list.allocateIndex()
      const revocable = await mandate({ credentialStatus: list.entry(index) })
      const evidence = await (await book(await approve(revocable), { narrowed: revocable })).evidence()
      await list.revoke(index)
      mock.timers.enable({ apis: ['Date'], now: Date.now() + 5 * YEAR })
      try {
        assert.deepEqual(await failures(evidence), [])
      } finally {
        mock.timers.reset()
      }
    })
  })

  describe('that does not verify', () => {
    it('a tampered leaf: its signature and its place in the tree no longer hold', async () => {
      const higher = { ...CONFIRMATION, price: eur(520) }
      const leaf = tamperJwt(bundle.leaf, (claims) => (claims.payloadHash = saltedHash(higher, bundle.salt)))
      const tampered = { ...bundle, leaf, payload: higher }
      assert.deepEqual(await failures(tampered), [
        ['signed message', REASON.signatureInvalid],
        ['inclusion proof', REASON.proofInvalid],
      ])
      const report = evidenceReport(await audit(tampered))
      assert.ok(report.includes(`✗ inclusion proof: ${REASON.proofInvalid}: the message is not in the conversation root`), report.join('\n'))
      assert.equal(report.at(-1), 'Not verified: 2 of 12 checks failed.')
    })

    it('a payload or a salt other than those of the leaf', async () => {
      assert.deepEqual(await failures({ ...bundle, payload: { ...CONFIRMATION, price: eur(520) } }), [['payload', REASON.evidenceInvalid]])
      assert.deepEqual(await failures({ ...bundle, salt: newSalt() }), [['payload', REASON.evidenceInvalid]])
    })

    it('a wrong inclusion proof, at either level', async () => {
      const { inner, outer } = bundle.proof
      const wrongHash = (proof: typeof inner) => ({ ...proof, path: [leafHash('another leaf'), ...proof.path.slice(1)] })
      const quote = await booking.evidence({ leaf: booking.quote })
      const other = await (await book(approval, { narrowed: d0 })).evidence()
      const inConversation = 'the message is not in the conversation root'
      const inTask = 'the conversation root is not in the anchored root'
      const cases: Array<[string, Partial<EvidenceBundle['proof']>, string]> = [
        ['a wrong hash', { inner: wrongHash(inner) }, inConversation],
        ['the index of another leaf', { inner: { ...inner, index: inner.index ^ 1 } }, inConversation],
        ['the proof of another leaf', { inner: quote.proof.inner }, inConversation],
        ['a conversation of another size', { inner: { ...inner, size: inner.size + 1 } }, inConversation],
        ['a missing hash', { outer: { ...outer, path: outer.path.slice(1) } }, inTask],
        ['a wrong hash above', { outer: wrongHash(outer) }, inTask],
        ['the proof of another task', { outer: other.proof.outer }, inTask],
      ]
      for (const [what, proof, detail] of cases) {
        const wrong = { ...bundle, proof: { ...bundle.proof, ...proof } }
        assert.deepEqual(await failures(wrong), [['inclusion proof', REASON.proofInvalid]], what)
        assert.equal(await detailOf(wrong, 'inclusion proof'), detail, what)
      }
    })

    it('a root or a co-signature of another task', async () => {
      const other = await (await book(approval, { narrowed: d0 })).evidence()
      assert.deepEqual(await failures({ ...bundle, proof: { ...bundle.proof, subtreeRoot: other.proof.subtreeRoot } }), [
        ['subtree root', REASON.evidenceInvalid],
        ['inclusion proof', REASON.proofInvalid],
      ])
      assert.deepEqual(await failures({ ...bundle, cosignature: other.cosignature }), [['co-signature', REASON.cosignInvalid]])
    })

    it('an answer of another task, or an answer to a request of another task', async () => {
      const other = await (await book(approval, { narrowed: d0 })).evidence()
      const { leaf, payload, salt } = other
      assert.deepEqual(await failures({ ...bundle, leaf, payload, salt }), [
        ['signed message', REASON.evidenceInvalid],
        ['inclusion proof', REASON.proofInvalid],
        ['request', REASON.evidenceInvalid],
      ])
      // The hotel confirms in this task what was asked in the other one. All the rest holds, each part in its own task.
      const { taskId, log, quote, confirmation, evidence } = await book(approval, { narrowed: d0, answering: other.request.record })
      const answer = log.get(taskId, confirmation)!
      const { request, delegations, mandate: narrowed, card } = other
      const mixed = {
        ...(await evidence({ leaf: quote })),
        ...{ leaf: answer.record, payload: answer.payload, salt: answer.salt, proof: proveNested(log, taskId, did('assistant'), did('hotel'), confirmation) },
        ...{ request, delegations, mandate: narrowed, card },
      }
      assert.deepEqual(await failures(mixed), [['request', REASON.evidenceInvalid]])
      assert.match(await detailOf(mixed, 'request'), /in this task$/)
    })

    it('signatures by a key that was not valid at the block of the anchor, although it was when it signed', async () => {
      const inTime = await (await book(approval, { narrowed: d0, agent: 'riverside' })).evidence()
      const rotate = () => changeOwner(a.riverside.actor, a.riverside.id, ethereumAddressOf(a.mallory.id))
      const late = await (await book(approval, { narrowed: d0, agent: 'riverside', beforeAnchor: rotate })).evidence()
      assert.deepEqual(await failures(late), [
        ['signed message', REASON.keyNotInDocument],
        ['subtree root', REASON.keyNotInDocument],
        ['co-signature', REASON.cosignInvalid],
        ['agent card', REASON.cardKey],
        ['delegation chain', REASON.evidenceInvalid],
        ['approval', REASON.evidenceInvalid],
      ])
      assert.deepEqual(await failures(inTime), [], 'the key was valid at the block of that anchor')
      // The document of an earlier block does not help: the auditor resolves its own.
      assert.deepEqual((await failures({ ...late, signerDocument: inTime.signerDocument })).slice(0, 2), [
        ['signer document', REASON.evidenceInvalid],
        ['signed message', REASON.keyNotInDocument],
      ])
    })

    it('a delegation outside the approved booking, or a request outside the delegation', async () => {
      const wide = await (await book(approval, { narrowed: d0, delegated: { ...APPROVED, maxAmount: eur(420) }, asked: APPROVED })).evidence()
      assert.deepEqual(await failures(wide), [['delegation chain', REASON.delegationWidens]])
      assert.match(await detailOf(wide, 'delegation chain'), /^delegation 1: .*maxAmount/)
      const otherOffer = await (await book(approval, { narrowed: d0, delegated: { ...APPROVED, offer: 'hotel-2' } })).evidence()
      assert.deepEqual(await failures(otherOffer), [['delegation chain', REASON.delegationWidens]])
      const overspent = await (await book(approval, { narrowed: d0, asked: { ...APPROVED, maxAmount: eur(420) } })).evidence()
      assert.deepEqual(await failures(overspent), [['delegation chain', REASON.requestOutsideDelegation]])
    })

    it('an approval that does not narrow the mandate it names', async () => {
      const dearer = { ...APPROVED, maxAmount: eur(500) }
      const evidence = await (await book(await approve(d0, { constraints: dearer }), { narrowed: d0, delegated: dearer })).evidence()
      assert.deepEqual(await failures(evidence), [['approval', REASON.delegationWidens]])
      assert.match(await detailOf(evidence, 'approval'), /maxAmount/)
      const outliving = await approve(d0, { expirationDate: new Date(Date.now() + YEAR) })
      assert.deepEqual(await failures(await (await book(outliving, { narrowed: d0 })).evidence()), [['approval', REASON.delegationWidens]])
    })

    it("an approval that names someone else's mandate", async () => {
      const theirs = await issueDelegation(a.mallory.actor, {
        issuer: did('mallory'),
        subject: did('assistant'),
        onBehalfOf: did('mallory'),
        actions: ['hotel.reserve'],
        constraints: MANDATE,
      })
      const evidence = await (await book(await approve(theirs), { narrowed: theirs })).evidence()
      assert.deepEqual(await failures(evidence), [['approval', REASON.evidenceInvalid]])
      assert.match(await detailOf(evidence, 'approval'), /signed by/)
    })

    it("a root that only claims to be Alice's", async () => {
      // Signed by Mallory (`iss`), with a second issuer claim that names Alice.
      const claims = { ...jwtPayload(credentialJwt(approval)), iss: did('mallory'), issuer: { id: did('alice') } }
      const forged = await signJws(a.mallory.actor, a.mallory.id, JSON.stringify(claims), { header: { typ: 'JWT' } })
      const evidence = await (await book(forged, { narrowed: d0 })).evidence()
      assert.deepEqual(await failures(evidence), [['delegation chain', REASON.delegationSignature]])
    })

    it('a request that the leaf does not answer, or with another payload', async () => {
      const quote = await booking.evidence({ leaf: booking.quote })
      assert.deepEqual((await failures({ ...bundle, request: quote.request }))[0], ['request', REASON.evidenceInvalid])
      const { record, payload, salt } = bundle.request
      const asked = [{ kind: 'data', data: { action: 'hotel.reserve', constraints: { ...APPROVED, maxAmount: eur(100) } } }]
      assert.notDeepEqual(payload, asked)
      assert.deepEqual(await failures({ ...bundle, request: { record, payload: asked, salt } }), [['request', REASON.evidenceInvalid]])
      const forged = tamperJwt(record, (claims) => (claims.payloadHash = saltedHash(asked, salt)))
      assert.deepEqual(await failures({ ...bundle, request: { record: forged, payload: asked, salt } }), [['request', REASON.evidenceInvalid]])
    })

    it('a delegated action without its delegations, its mandate or the card', async () => {
      const without = (...fields: Array<keyof EvidenceBundle>) => Object.fromEntries(Object.entries(bundle).filter(([field]) => !fields.includes(field as keyof EvidenceBundle)))
      assert.deepEqual(await failures(without('delegations', 'mandate')), [['delegation chain', REASON.delegationMissing]])
      assert.deepEqual(await failures({ ...bundle, delegations: bundle.delegations!.slice(1) }), [
        ['delegation chain', REASON.delegationBroken],
        ['approval', REASON.evidenceInvalid],
      ])
      assert.deepEqual(await failures(without('mandate')), [['approval', REASON.evidenceInvalid]])
      assert.match(await detailOf(without('mandate'), 'approval'), /which is not in the bundle/)
      assert.deepEqual(await failures({ ...bundle, mandate: credentialJwt(await mandate()) }), [['approval', REASON.evidenceInvalid]])
      assert.deepEqual((await failures(without('card')))[0], ['agent card', REASON.evidenceInvalid])
      assert.deepEqual((await failures({ ...bundle, card: cards.riverside }))[0], ['agent card', REASON.cardBinding])
      const looser = structuredClone(bundle.card!)
      looser.description = 'Rooms, at any price'
      assert.deepEqual((await failures({ ...bundle, card: looser }))[0], ['agent card', REASON.cardSignature])
    })

    it('a task that the coordinator did not anchor: nothing else can be checked', async () => {
      for (const change of [{ anchoredBy: did('hotel') }, { taskId: randomTaskId() }]) {
        const verified = await audit({ ...bundle, ...change })
        assert.equal(verified.reason, REASON.notAnchored)
        assert.deepEqual(verified.checks.map((c) => [c.check, c.ok]), [['bundle', true], ['anchor', false]])
        assert.equal(verified.payload, undefined)
      }
    })

    it('what is not an evidence bundle', async () => {
      const cases: Array<[unknown, RegExp]> = [
        [{ type: 'note' }, /^not an evidence bundle$/],
        ['evidence', /^not an evidence bundle$/],
        [{ ...bundle, verdict: 'guilty' }, /^unexpected fields: verdict$/],
        [{ ...bundle, taskId: 'task-1' }, /^taskId/],
        [{ ...bundle, anchoredBy: 'did:web:example.org' }, /^anchoredBy/],
        [{ ...bundle, leaf: bundle.request.record }, /^the leaf is not a signed answer$/],
        [{ ...bundle, salt: 'short' }, /^the leaf has no salt$/],
        [{ ...bundle, proof: { ...bundle.proof, outer: undefined } }, /^no nested inclusion proof$/],
        [{ ...bundle, request: { ...bundle.request, record: bundle.leaf } }, /^no signed request$/],
        [{ ...bundle, delegations: 'none' }, /^the delegations are not a list of JWTs$/],
        [{ ...bundle, mandate: {} }, /^the mandate is not a JWT$/],
        [{ ...bundle, card: 'signed' }, /^the card is not a JSON object$/],
      ]
      for (const [value, detail] of cases) {
        const verified = await audit(value)
        assert.deepEqual(verified.checks.map((c) => [c.check, c.reason]), [['bundle', REASON.evidenceInvalid]], String(detail))
        assert.match(verified.checks[0]!.detail, detail)
      }
    })
  })

  it('is built only from an answer of the agent, in a task that was anchored', async () => {
    await assert.rejects(booking.evidence({ leaf: leafHash('x') }), /no leaf/)
    await assert.rejects(booking.evidence({ server: did('riverside') }), /is not an answer of/)
    await assert.rejects(booking.evidence({ coordinator: did('hotel') }), /was not anchored by/)
  })

  describe('the command verify-evidence', () => {
    const run = promisify(execFile)
    /** Runs the command as anyone would: in a process of its own, with a file and two public addresses. */
    const verify = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
      const command = ['--import', 'tsx', 'scripts/verify-evidence.ts', ...args]
      try {
        return { code: 0, ...(await run(process.execPath, command, { cwd: ROOT })) }
      } catch (e) {
        const { code, stdout, stderr } = e as { code: number; stdout: string; stderr: string }
        return { code, stdout, stderr }
      }
    }
    const file = (name: string, content: string) => {
      const target = path.join(data.dir, name)
      writeFileSync(target, content)
      return target
    }
    const chain = () => ['--rpc', setup!.network.rpcUrl, '--anchor', location.address]

    it('exits with 0 when the evidence verifies, and 1 when a check fails', async () => {
      const verified = await verify([file('evidence.json', JSON.stringify(bundle)), ...chain()])
      assert.equal(verified.code, 0, verified.stderr)
      assert.match(verified.stdout, /✓ inclusion proof: /)
      assert.match(verified.stdout, /Verified: all 12 checks passed\.\n$/)
      const refused = await verify([file('tampered.json', JSON.stringify({ ...bundle, payload: { ...CONFIRMATION, price: eur(520) } })), ...chain()])
      assert.equal(refused.code, 1)
      assert.match(refused.stdout, /✗ payload: /)
      assert.match(refused.stdout, /Not verified: 1 of 12 checks failed\.\n$/)
    })

    it('exits with 2 when nothing could be verified, which says nothing about the evidence', async () => {
      const evidence = path.join(data.dir, 'evidence.json')
      const cases: Array<[string[], RegExp]> = [
        [[evidence], /^usage: /],
        [[path.join(data.dir, 'missing.json'), ...chain()], /^cannot read the bundle/],
        [[file('broken.json', '{'), ...chain()], /^cannot read the bundle/],
        [[evidence, '--rpc', 'http://127.0.0.1:9', '--anchor', location.address], /^no chain answers/],
        [[evidence, '--rpc', setup!.network.rpcUrl, '--anchor', ethereumAddressOf(a.mallory.id)], /^no TaskAnchor contract/],
      ]
      for (const [args, message] of cases) {
        const { code, stdout, stderr } = await verify(args)
        assert.equal(code, 2, String(message))
        assert.match(stderr, message)
        assert.equal(stdout, '')
      }
    })
  })
})

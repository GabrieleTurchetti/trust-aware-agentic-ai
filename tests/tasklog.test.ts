/**
 * The signed task log on a local chain: salted payload hashes, leaves,
 * conversations that both sides compute alike, subtree roots, the task tree,
 * nested proofs, co-signatures with a deadline, and the anchor.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  anchorTask,
  answerCosignRequest,
  buildEvidence,
  type ChainSetup,
  collectCosignatures,
  type CosignTarget,
  conversationTree,
  ethereumAddressOf,
  fundAddress,
  issueDisputeRuling,
  isSalt,
  leafHash,
  type LogEntry,
  newSalt,
  nestedRootOf,
  orderLeaves,
  parseSsiMessage,
  proveIn,
  proveNested,
  randomTaskId,
  readRecord,
  readTaskAnchor,
  REASON,
  recordEntry,
  revertReason,
  rulingsBehaviourSource,
  saltedHash,
  setupLocalChain,
  signCosignature,
  signReceipt,
  signRecord,
  signSubtreeRoot,
  signTaskRequest,
  TaskLog,
  taskTree,
  verifyCosignature,
  verifyEvidence,
  verifyInclusion,
  verifyNestedInclusion,
  verifyReceipt,
  verifyRecord,
  verifySubtreeRoot,
  verifyTaskResponse,
} from 'trust-aware-agentic-ai'
import { closeActors, createActors, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const NAMES = ['assistant', 'hotel', 'tours', 'silent', 'arbiter'] as const
type Name = (typeof NAMES)[number]

describe('salted payload hashes', () => {
  const payload = { offer: 'hotel-1', price: { amount: 390, currency: 'EUR' } }

  it('hash the canonical JSON of the payload with a fresh 16-byte salt', () => {
    const salt = newSalt()
    assert.equal(isSalt(salt), true)
    assert.equal(Buffer.from(salt, 'base64url').length, 16)
    assert.equal(saltedHash(payload, salt), saltedHash({ price: { currency: 'EUR', amount: 390 }, offer: 'hotel-1' }, salt), 'key order does not matter')
    assert.notEqual(saltedHash(payload, newSalt()), saltedHash(payload, newSalt()), 'the same payload under two salts cannot be linked')
    assert.notEqual(saltedHash(payload, salt), saltedHash({ ...payload, price: { amount: 520, currency: 'EUR' } }, salt))
    assert.throws(() => saltedHash(payload, 'c2hvcnQ'), /16 bytes/)
    assert.equal(isSalt('not base64url!'), false)
  })
})

describe('the signed task log on a local chain', { timeout: 180_000 }, () => {
  const data = tempDir('tasklog')
  let setup: ChainSetup | undefined
  let a: Record<Name, TestActor>
  const did = (name: Name) => a[name].id.did
  const taskId = randomTaskId()
  /** The assistant's log, and each agent's own. */
  const logs = { assistant: new TaskLog({ dir: path.join(data.dir, 'assistant-log') }), hotel: new TaskLog(), tours: new TaskLog() }
  const pending: Partial<Record<'hotel' | 'tours', string[]>> = {}
  const confirmation = { status: 'confirmed', hotel: 'Hotel Strand', nights: 2, price: { amount: 390, currency: 'EUR' } }
  let confirmationLeaf: string

  /**
   * One exchange of the conversation between the assistant and `server`, as
   * the ADK integration makes it: request, receipt and response on the
   * server's side, checks and the client's receipt on the assistant's side.
   */
  const exchange = async (server: 'hotel' | 'tours', seq: number, step: string, request: unknown, answer: unknown) => {
    const signed = await signTaskRequest(a.assistant.actor, a.assistant.id, {
      audience: did(server),
      nonce: 'n',
      messageId: `${server}-${seq}`,
      content: request,
      taskId,
      seq,
      step,
      receipts: pending[server] ?? [],
    })
    // The server.
    const serverLog = logs[server]
    serverLog.record(signed.request, { payload: request, salt: signed.salt })
    for (const receipt of signed.receipts ?? []) serverLog.record(receipt)
    const receipt = await signReceipt(a[server].actor, a[server].id, signed.request)
    serverLog.record(receipt)
    const salt = newSalt()
    const response = await signRecord(a[server].actor, a[server].id, {
      kind: 'response',
      aud: did('assistant'),
      taskId,
      seq,
      step,
      payloadHash: saltedHash(answer, salt),
      inReplyTo: leafHash(signed.request),
    })
    serverLog.record(response, { payload: answer, salt })
    // The assistant, which records in another order than the server.
    const message = { type: 'task-response', did: did(server), nonce: 'next', receipt, response, salt }
    const check = await verifyTaskResponse(a.assistant.actor, message, { server: did(server), request: signed.request, content: answer })
    assert.equal(check.ok, true, check.reason)
    const clientReceipt = await signReceipt(a.assistant.actor, a.assistant.id, response)
    logs.assistant.record(clientReceipt)
    logs.assistant.record(response, { payload: answer, salt })
    logs.assistant.record(receipt)
    logs.assistant.record(signed.request, { payload: request, salt: signed.salt })
    pending[server] = [clientReceipt]
    return { signed, receipt, response, salt, message }
  }

  /** The assistant closes a conversation: its last receipts go to the server, which signs the root. */
  const close = async (server: 'hotel' | 'tours') => {
    for (const receipt of pending[server] ?? []) logs[server].record(receipt)
    pending[server] = []
    const subtree = await signSubtreeRoot(a[server].actor, a[server].id, logs[server], taskId, did('assistant'))
    const check = await verifySubtreeRoot(a.assistant.actor, subtree.record, { server: did(server), client: did('assistant'), taskId, log: logs.assistant })
    return { subtree, check }
  }

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.tasklog })
    a = await createActors(NAMES, data.dir, setup.network)
    await fundAddress(setup.deployer, ethereumAddressOf(a.assistant.id))
  })

  after(async () => {
    if (a) await closeActors(a)
    await setup?.stop()
    data.cleanup()
  })

  it('signs leaves, and verifies their signer, kind and shape', async () => {
    const entry = await signRecord(a.assistant.actor, a.assistant.id, { kind: 'entry', taskId, seq: 99, step: 'note', payloadHash: saltedHash('x', newSalt()) })
    const verified = await verifyRecord(a.assistant.actor, entry, { kind: 'entry', signer: did('assistant') })
    assert.equal(verified.ok, true)
    assert.equal((await verifyRecord(a.assistant.actor, entry, { kind: 'receipt' })).ok, false)
    assert.equal((await verifyRecord(a.assistant.actor, entry, { signer: did('hotel') })).reason, REASON.signerMismatch)
    const [header, , signature] = entry.split('.')
    const tampered = `${header}.${Buffer.from(JSON.stringify({ ...readRecord(entry), step: 'other' })).toString('base64url')}.${signature}`
    assert.equal((await verifyRecord(a.assistant.actor, tampered)).reason, REASON.signatureInvalid)
    await assert.rejects(signRecord(a.assistant.actor, a.assistant.id, { kind: 'entry', taskId, seq: 1, step: 'note' }), /no payload hash/)
  })

  it('keeps both sides of a conversation alike: the same leaves give the same tree, whatever the order they arrived in', async () => {
    await exchange('hotel', 1, 'quote', { request: 'quote', nights: 2 }, { offer: 'hotel-1', price: { amount: 390, currency: 'EUR' } })
    const booking = await exchange('hotel', 2, 'booking', { action: 'hotel.reserve', offer: 'hotel-1' }, confirmation)
    confirmationLeaf = booking.response
    await exchange('tours', 1, 'quote', { request: 'quote' }, { offer: 'tour-1', price: { amount: 60, currency: 'EUR' } })

    for (const server of ['hotel', 'tours'] as const) {
      const ours = conversationTree(logs.assistant, taskId, did('assistant'), did(server))
      const theirs = conversationTree(logs[server], taskId, did('assistant'), did(server))
      // The server still lacks the assistant's receipt of its last response.
      assert.equal(theirs.size, ours.size - 1, server)
    }
    // Leaves are ordered by exchange, then by hash: each exchange holds a request, a response and two receipts.
    const hotel = conversationTree(logs.assistant, taskId, did('assistant'), did('hotel'))
    assert.deepEqual(hotel.entries.map((e) => e.claims.seq), [1, 1, 1, 1, 2, 2, 2, 2])
    for (const seq of [1, 2]) {
      const kinds = hotel.entries.filter((e) => e.claims.seq === seq).map((e) => e.claims.kind)
      assert.deepEqual(kinds.sort(), ['receipt', 'receipt', 'request', 'response'], `exchange ${seq}`)
    }
    assert.deepEqual(orderLeaves([...hotel.entries].reverse()).map((e) => e.hash), hotel.leaves)
  })

  it('checks the signed response against the request and the content received', async () => {
    const { signed, message } = await exchange('tours', 2, 'booking', { action: 'tour.book' }, { status: 'confirmed' })
    const check = (msg: unknown, content: unknown = { status: 'confirmed' }, request = signed.request) =>
      verifyTaskResponse(a.assistant.actor, msg, { server: did('tours'), request, content })
    assert.equal((await check(message, { status: 'cancelled' })).reason, REASON.responseContent)
    assert.equal((await check({ ...message, receipt: undefined })).reason, REASON.responseMissing)
    const other = await signTaskRequest(a.assistant.actor, a.assistant.id, { audience: did('tours'), nonce: 'n', messageId: 'x', content: {}, taskId, seq: 2, step: 'booking' })
    assert.equal((await check(message, undefined, other.request)).reason, REASON.responseInvalid)
    const strangerReceipt = await signReceipt(a.tours.actor, a.tours.id, other.request)
    assert.equal((await check({ ...message, receipt: strangerReceipt })).reason, REASON.receiptInvalid)
  })

  it('verifies receipts: signed by the receiver, of a message of the conversation', async () => {
    const [receipt] = pending.hotel!
    const of = leafHash(confirmationLeaf)
    assert.equal((await verifyReceipt(a.hotel.actor, receipt!, { signer: did('assistant'), audience: did('hotel'), taskId, of })).ok, true)
    assert.equal((await verifyReceipt(a.hotel.actor, receipt!, { signer: did('assistant'), audience: did('tours'), taskId, of })).ok, false)
    assert.equal((await verifyReceipt(a.hotel.actor, receipt!, { signer: did('assistant'), audience: did('hotel'), taskId, of: () => false })).ok, false)
  })

  it('closes the conversations: each server signs its root, which matches the assistant\'s copy', async () => {
    for (const server of ['hotel', 'tours'] as const) {
      const { subtree, check } = await close(server)
      assert.equal(check.ok, true, `${server}: ${check.reason}`)
      assert.equal(check.reason, REASON.logMatches)
      assert.deepEqual(check.ours, { root: subtree.claims.root, size: subtree.claims.size })
      logs.assistant.record(subtree.record)
    }
  })

  it('tells when the two copies of a conversation differ', async () => {
    const otherTask = randomTaskId()
    const lonely = new TaskLog()
    const request = await signTaskRequest(a.assistant.actor, a.assistant.id, { audience: did('hotel'), nonce: 'n', messageId: 'm', content: {}, taskId: otherTask, seq: 1, step: 'quote' })
    lonely.record(request.request, { payload: {}, salt: request.salt })
    const subtree = await signSubtreeRoot(a.hotel.actor, a.hotel.id, new TaskLog(), otherTask, did('assistant'))
    const check = await verifySubtreeRoot(a.assistant.actor, subtree.record, { server: did('hotel'), client: did('assistant'), taskId: otherTask, log: lonely })
    assert.equal(check.reason, REASON.logMismatch)
    assert.deepEqual([check.claims?.size, check.ours.size], [0, 1])
  })

  it("builds the task tree from the assistant's entries and the servers' roots, and proves a confirmation in it", async () => {
    const decision = { agent: did('hotel'), score: 0.9, threshold: 0.7, outcome: 'accepted' }
    const entry = await recordEntry(a.assistant.actor, a.assistant.id, logs.assistant, { taskId, step: 'trust-decision', payload: decision })
    assert.equal(entry.claims.payloadHash, saltedHash(decision, entry.salt!))
    const tree = taskTree(logs.assistant, taskId, did('assistant'))
    assert.deepEqual(tree.entries.map((e) => e.claims.kind).sort(), ['entry', 'subtree-root', 'subtree-root'])

    // From the hotel's confirmation, through the hotel's root, to the task root.
    const proof = proveNested(logs.assistant, taskId, did('assistant'), did('hotel'), leafHash(confirmationLeaf))
    assert.equal(verifyNestedInclusion(leafHash(confirmationLeaf), proof, tree.root), true)
    const nested = nestedRootOf(leafHash(confirmationLeaf), proof)
    assert.equal(nested.ok && nested.subtree.iss, did('hotel'))
    // Another leaf, another subtree root or another root: no.
    assert.equal(verifyNestedInclusion(leafHash(entry.record), proof, tree.root), false)
    const toursRoot = logs.assistant.subtreeRoot(taskId, did('tours'), did('assistant'))!
    assert.equal(verifyNestedInclusion(leafHash(confirmationLeaf), { ...proof, subtreeRoot: toursRoot.record }, tree.root), false)
    assert.equal(verifyNestedInclusion(leafHash(confirmationLeaf), proof, leafHash('another root')), false)
    // The assistant's own entries are leaves of the task tree itself.
    assert.equal(verifyInclusion(entry.hash, proveIn(tree, entry.hash), tree.root), true)
  })

  it('keeps the log in a folder, one file per task, with payloads and salts', () => {
    const reopened = new TaskLog({ dir: path.join(data.dir, 'assistant-log') })
    const before = logs.assistant.entries(taskId)
    const after = reopened.entries(taskId)
    assert.deepEqual(after.map((e: LogEntry) => [e.hash, e.salt]), before.map((e) => [e.hash, e.salt]))
    assert.equal(taskTree(reopened, taskId, did('assistant')).root, taskTree(logs.assistant, taskId, did('assistant')).root)
    assert.throws(() => reopened.record(confirmationLeaf, { payload: { status: 'confirmed', price: 520 }, salt: newSalt() }), /do not match/)
  })

  it('collects co-signatures until the deadline: one signed, one refused, one missing; then anchors the root once', async () => {
    const tree = taskTree(logs.assistant, taskId, did('assistant'))
    const roots = (server: 'hotel' | 'tours') => logs.assistant.subtreeRoot(taskId, did(server), did('assistant'))!.record
    const targets: CosignTarget[] = [
      { did: did('hotel'), name: 'hotel', leaf: roots('hotel') },
      { did: did('tours'), name: 'tours', leaf: roots('tours') },
      { did: did('silent'), name: 'silent', leaf: roots('tours') },
    ]
    const outcomes = await collectCosignatures(
      a.assistant.actor,
      taskId,
      tree,
      targets,
      async (target, request) => {
        if (target.did === did('silent')) return new Promise(() => {}) // never answers
        // The tours agent receives a tampered proof, and refuses.
        const sent = target.did === did('tours') ? { ...request, path: request.path.map((h, i) => (i === 0 ? leafHash('x') : h)) } : request
        const server = target.did === did('hotel') ? 'hotel' : 'tours'
        return answerCosignRequest(a[server].actor, a[server].id, logs[server], parseSsiMessage(sent) as typeof request)
      },
      { deadlineMs: 500 },
    )
    assert.deepEqual(
      outcomes.map((o) => [o.name, o.status, o.reason]),
      [
        ['hotel', 'signed', REASON.cosigned],
        ['tours', 'refused', `${REASON.cosignRefused}: ${REASON.proofInvalid}`],
        ['silent', 'missing', REASON.cosignMissing],
      ],
    )
    const cosignature = outcomes[0]!.cosignature!
    assert.equal((await verifyCosignature(a.assistant.actor, cosignature, { signer: did('hotel'), taskId, root: tree.root, size: tree.size })).ok, true)
    assert.equal((await verifyCosignature(a.assistant.actor, cosignature, { signer: did('hotel'), taskId, root: leafHash('x'), size: tree.size })).reason, REASON.cosignInvalid)
    assert.ok(logs.hotel.entries(taskId).some((e) => e.claims.kind === 'cosignature'), 'the hotel keeps what it co-signed')

    const location = { chainId: setup!.network.chainId, address: setup!.taskAnchor }
    const anchored = await anchorTask(a.assistant.actor, a.assistant.id, location, { taskId, root: tree.root, size: tree.size, outcomes, log: logs.assistant })
    const onChain = await readTaskAnchor(a.assistant.actor.provider, location, { identity: did('assistant'), taskId })
    assert.equal(onChain?.root, tree.root)
    assert.equal(onChain?.blockNumber, anchored.transaction.blockNumber)
    const record = await verifyRecord(a.assistant.actor, anchored.record, { kind: 'anchor-record', signer: did('assistant') })
    assert.ok(record.ok)
    assert.deepEqual(record.claims.cosignatures, [cosignature])
    assert.deepEqual(record.claims.missing, [did('silent')])
    assert.deepEqual(record.claims.refused, [{ did: did('tours'), reason: `${REASON.cosignRefused}: ${REASON.proofInvalid}` }])
    assert.deepEqual((record.claims.anchor as { txHash: string }).txHash, anchored.transaction.txHash)

    // A task is anchored once.
    const again = await anchorTask(a.assistant.actor, a.assistant.id, location, { taskId, root: leafHash('another'), size: 1, outcomes: [] }).catch((e: unknown) => e)
    assert.equal(revertReason(again), 'AlreadyAnchored')
  })

  describe('evidence and rulings', () => {
    const location = () => ({ chainId: setup!.network.chainId, address: setup!.taskAnchor })
    const evidence = () =>
      buildEvidence(a.assistant.actor, logs.assistant, { taskId, coordinator: did('assistant'), server: did('hotel'), leaf: leafHash(confirmationLeaf), anchor: location() })
    /** The arbiter checks a bundle against the chain. */
    const check = (bundle: unknown) => verifyEvidence(a.arbiter.actor, bundle, { anchor: location() })

    it("builds the evidence of the hotel's confirmation, and the arbiter verifies it against the chain", async () => {
      const bundle = await evidence()
      const verified = await check(JSON.parse(JSON.stringify(bundle)))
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
      ])
      assert.equal(verified.claims?.iss, did('hotel'))
      assert.deepEqual(verified.payload, confirmation)
      assert.deepEqual(verified.revealed, {
        payloads: 1,
        hashes: bundle.proof.inner.path.length + bundle.proof.outer.path.length,
        conversationLeaves: bundle.proof.inner.size,
        taskLeaves: bundle.proof.outer.size,
      })
    })

    it('refuses evidence that was tampered with, whatever part', async () => {
      const bundle = await evidence()
      const otherRoot = await signCosignature(a.hotel.actor, a.hotel.id, { taskId, root: leafHash('another root'), size: bundle.proof.outer.size })
      const cases: Array<[string, unknown, string]> = [
        ['a higher price', { ...bundle, payload: { ...confirmation, price: { amount: 520, currency: 'EUR' } } }, REASON.evidenceInvalid],
        ['another salt', { ...bundle, salt: newSalt() }, REASON.evidenceInvalid],
        ['another payload revealed', { ...bundle, quote: { offer: 'hotel-1' } }, REASON.evidenceInvalid],
        ["another identity's anchor", { ...bundle, anchoredBy: did('hotel') }, REASON.notAnchored],
        ['a forged document', { ...bundle, signerDocument: { ...bundle.signerDocument, verificationMethod: [] } }, REASON.evidenceInvalid],
        ['a co-signature of another root', { ...bundle, cosignature: otherRoot }, REASON.cosignInvalid],
        ['another subtree root', { ...bundle, proof: { ...bundle.proof, subtreeRoot: logs.assistant.subtreeRoot(taskId, did('tours'), did('assistant'))!.record } }, REASON.evidenceInvalid],
        ['a shortened proof', { ...bundle, proof: { ...bundle.proof, outer: { ...bundle.proof.outer, path: bundle.proof.outer.path.slice(1) } } }, REASON.proofInvalid],
        ['not a bundle', { type: 'note' }, REASON.evidenceInvalid],
      ]
      for (const [what, tampered, reason] of cases) assert.equal((await check(tampered)).reason, reason, what)
    })

    it('counts only the rulings upheld against an agent by a trusted arbiter, in the window', async () => {
      const rule = (arbiter: 'arbiter' | 'silent', subject: string, outcome: 'upheld' | 'dismissed', issuanceDate?: Date) =>
        issueDisputeRuling(a[arbiter].actor, {
          issuer: did(arbiter),
          subject,
          claimant: did('assistant'),
          taskId,
          outcome,
          evidence: leafHash(confirmationLeaf),
          summary: 'charged €520 for a stay confirmed at €390',
          ...(issuanceDate ? { issuanceDate } : {}),
        })
      const rulings = [
        await rule('arbiter', did('hotel'), 'upheld'),
        await rule('arbiter', did('hotel'), 'dismissed'),
        await rule('silent', did('hotel'), 'upheld'),
        await rule('arbiter', did('hotel'), 'upheld', new Date(Date.now() - 400 * 24 * 3600 * 1000)),
        await rule('arbiter', did('tours'), 'upheld'),
      ]
      const source = rulingsBehaviourSource(a.assistant.actor, { rulings: async () => rulings, arbiters: [did('arbiter')] })
      const hotel = await source(did('hotel'))
      assert.equal(hotel.factor, 0.5)
      assert.equal(hotel.rulings.length, 2, 'the old one is held, but out of the window')
      const twice = rulingsBehaviourSource(a.assistant.actor, { rulings: async () => [rulings[0]!, await rule('arbiter', did('hotel'), 'upheld')], arbiters: [did('arbiter')] })
      assert.equal((await twice(did('hotel'))).factor, 0.25)
      assert.equal((await source(did('silent'))).factor, 1)
    })
  })
})

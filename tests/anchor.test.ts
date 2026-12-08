import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { Contract, hexlify, Interface, Wallet, ZeroHash } from 'ethers'
import {
  anchorTaskRoot,
  type ChainSetup,
  ethereumAddressOf,
  ethereumSigner,
  fundAddress,
  isBytes32,
  randomTaskId,
  readTaskAnchor,
  revertReason,
  setupLocalChain,
  TASK_ANCHOR_ABI,
  type TaskAnchorLocation,
} from 'trust-aware-agentic-ai'
import { changeOwner, closeActors, createActors, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const randomRoot = () => hexlify(randomBytes(32))

describe('task ids and roots', () => {
  it('are 32-byte hex strings', () => {
    assert.equal(isBytes32(ZeroHash), true)
    assert.equal(isBytes32('0x1234'), false)
    assert.equal(isBytes32(`0x${'g'.repeat(64)}`), false)
    assert.equal(isBytes32(42), false)
  })

  it('are fresh at every call', () => {
    const ids = new Set(Array.from({ length: 50 }, () => randomTaskId()))
    assert.equal(ids.size, 50)
    for (const id of ids) assert.ok(isBytes32(id))
  })

  it('names the custom error of a reverted call, if any', () => {
    assert.equal(revertReason({ revert: { name: 'AlreadyAnchored' } }), 'AlreadyAnchored')
    assert.equal(revertReason({ data: new Interface(TASK_ANCHOR_ABI).encodeErrorResult('EmptyRoot', []) }), 'EmptyRoot')
    assert.equal(revertReason({ data: '0xdeadbeef', reason: 'out of gas' }), 'out of gas')
    assert.equal(revertReason({ reason: 'out of gas' }), 'out of gas')
    assert.equal(revertReason(new Error('network down')), undefined)
  })
})

describe('task anchors on a local chain', { timeout: 120_000 }, () => {
  const data = tempDir('anchor')
  let setup: ChainSetup | undefined
  let coordinator: TestActor, other: TestActor, rotating: TestActor
  let location: TaskAnchorLocation

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.anchor })
    ;({ coordinator, other, rotating } = await createActors(['coordinator', 'other', 'rotating'], data.dir, setup.network))
    for (const actor of [coordinator, other, rotating]) await fundAddress(setup.deployer, ethereumAddressOf(actor.id))
    location = { chainId: setup.network.chainId, address: setup.taskAnchor }
  })

  after(async () => {
    await closeActors({ coordinator, other, rotating })
    await setup?.stop()
    data.cleanup()
  })

  it("anchors a root once, on behalf of the signer's identity, and reads it back", async () => {
    const taskId = randomTaskId()
    const root = randomRoot()
    const tx = await anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId, root })
    assert.equal(tx.identity, ethereumAddressOf(coordinator.id))
    assert.ok(tx.gasUsed > 0n)

    const record = await readTaskAnchor(coordinator.actor.provider, location, { identity: coordinator.id.did, taskId })
    assert.ok(record)
    assert.equal(record.root, root)
    assert.equal(record.identity, ethereumAddressOf(coordinator.id))
    assert.equal(record.blockNumber, tx.blockNumber)
    const block = await coordinator.actor.provider.getBlock(tx.blockNumber)
    assert.equal(record.timestamp, block!.timestamp)

    const receipt = await coordinator.actor.provider.getTransactionReceipt(tx.txHash)
    const events = receipt!.logs.map((log) => new Interface(TASK_ANCHOR_ABI).parseLog(log)).filter((e) => e !== null)
    assert.equal(events.length, 1)
    assert.equal(events[0]!.name, 'TaskAnchored')
    assert.deepEqual([...events[0]!.args], [taskId, root, tx.identity, ethereumAddressOf(coordinator.id)])
  })

  it('refuses a second anchor of the same identity for the same task, even with another root', async () => {
    const taskId = randomTaskId()
    const root = randomRoot()
    await anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId, root })
    await assert.rejects(
      anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId, root: randomRoot() }),
      (e) => revertReason(e) === 'AlreadyAnchored',
    )
    assert.equal((await readTaskAnchor(coordinator.actor.provider, location, { identity: coordinator.id.did, taskId }))?.root, root)
  })

  it("keeps each identity's anchors apart: a participant who anchors the task first does not take the coordinator's place", async () => {
    const taskId = randomTaskId()
    const junk = randomRoot()
    const root = randomRoot()
    await anchorTaskRoot(other.actor, other.id, location, { taskId, root: junk })
    await anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId, root })
    assert.equal((await readTaskAnchor(coordinator.actor.provider, location, { identity: coordinator.id.did, taskId }))?.root, root)
    assert.equal((await readTaskAnchor(coordinator.actor.provider, location, { identity: ethereumAddressOf(other.id), taskId }))?.root, junk)
  })

  it('refuses to anchor for an identity the signer does not own', async () => {
    const contract = new Contract(location.address, TASK_ANCHOR_ABI, ethereumSigner(other.actor, other.id))
    const taskId = randomTaskId()
    await assert.rejects(
      contract.anchor!(taskId, randomRoot(), ethereumAddressOf(coordinator.id)),
      (e) => revertReason(e) === 'NotIdentityOwner',
    )
    assert.equal(await readTaskAnchor(other.actor.provider, location, { identity: coordinator.id.did, taskId }), undefined)
  })

  it('refuses the zero root, which means "not anchored"', async () => {
    await assert.rejects(
      anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId: randomTaskId(), root: ZeroHash }),
      (e) => revertReason(e) === 'EmptyRoot',
    )
  })

  it('reads nothing for a task that was never anchored', async () => {
    assert.equal(await readTaskAnchor(coordinator.actor.provider, location, { identity: coordinator.id.did, taskId: randomTaskId() }), undefined)
  })

  it('rejects malformed task ids and roots before sending anything', async () => {
    await assert.rejects(
      anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId: '0x1234', root: randomRoot() }),
      /taskId must be 0x followed by 64 hex digits/,
    )
    await assert.rejects(
      anchorTaskRoot(coordinator.actor, coordinator.id, location, { taskId: randomTaskId(), root: 'root' }),
      /root must be 0x followed by 64 hex digits/,
    )
    await assert.rejects(readTaskAnchor(coordinator.actor.provider, location, { identity: coordinator.id.did, taskId: 'task-1' }), /taskId must be/)
    await assert.rejects(readTaskAnchor(coordinator.actor.provider, location, { identity: 'someone', taskId: randomTaskId() }), /not an Ethereum address or a did:ethr/)
  })

  it('lets the new owner anchor after an owner change, and not the old key', async () => {
    const newOwner = Wallet.createRandom().connect(rotating.actor.provider)
    await fundAddress(setup!.deployer, newOwner.address)
    await changeOwner(rotating.actor, rotating.id, newOwner.address)

    const taskId = randomTaskId()
    await assert.rejects(
      anchorTaskRoot(rotating.actor, rotating.id, location, { taskId, root: randomRoot() }),
      (e) => revertReason(e) === 'NotIdentityOwner',
    )
    const tx = await anchorTaskRoot(rotating.actor, rotating.id, location, { taskId, root: randomRoot() }, { signer: newOwner })
    const record = await readTaskAnchor(rotating.actor.provider, location, { identity: rotating.id.did, taskId })
    assert.equal(record?.identity, ethereumAddressOf(rotating.id))
    assert.equal(record?.root, tx.root)
  })
})

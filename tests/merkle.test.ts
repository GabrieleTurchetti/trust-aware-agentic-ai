/**
 * RFC 9162 Merkle trees: the test vectors of RFC 6962, every proof of every
 * tree up to 64 leaves, and tampered proofs.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  EMPTY_TREE_HASH,
  inclusionProof,
  isMerkleHash,
  leafHash,
  merkleRoot,
  type MerkleHash,
  nodeHash,
  rootFromInclusionProof,
  verifyInclusion,
} from 'trust-aware-agentic-ai'

/** The eight leaves of the RFC 6962 test data (certificate-transparency). */
const LEAVES = ['', '00', '10', '2021', '3031', '40414243', '5051525354555657', '606162636465666768696a6b6c6d6e6f'].map((hex) =>
  leafHash(Buffer.from(hex, 'hex')),
)

/** The roots of the first n of those leaves, for n from 0 to 8. */
const ROOTS = [
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d',
  'fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125',
  'aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77',
  'd37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7',
  '4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4',
  '76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef',
  'ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c',
  '5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328',
].map((hex) => `0x${hex}`)

/** Inclusion proofs of the same test data: leaf index, tree size, audit path. */
const PROOFS: Array<[number, number, string[]]> = [
  [0, 1, []],
  [0, 8, ['96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7', '5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e', '6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4']],
  [5, 8, ['bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b', 'ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0', 'd37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7']],
  [2, 3, ['fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125']],
  [1, 5, ['6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d', '5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e', 'bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b']],
]

const leavesOf = (n: number) => Array.from({ length: n }, (_, i) => leafHash(`leaf ${i}`))
const flip = (hash: MerkleHash) => `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}`

describe('RFC 9162 Merkle trees', () => {
  it('computes the roots of the RFC 6962 test vectors', () => {
    assert.equal(EMPTY_TREE_HASH, ROOTS[0])
    for (let n = 0; n <= 8; n++) assert.equal(merkleRoot(LEAVES.slice(0, n)), ROOTS[n], `size ${n}`)
  })

  it('computes and verifies the inclusion proofs of the RFC 6962 test vectors', () => {
    for (const [index, size, path] of PROOFS) {
      const proof = inclusionProof(LEAVES.slice(0, size), index)
      assert.deepEqual(proof, { index, size, path: path.map((hex) => `0x${hex}`) }, `leaf ${index} of ${size}`)
      assert.equal(verifyInclusion(LEAVES[index]!, proof, ROOTS[size]!), true)
    }
  })

  it('proves every leaf of every tree from 1 to 64 leaves, with at most ⌈log2 n⌉ hashes', () => {
    for (let n = 1; n <= 64; n++) {
      const leaves = leavesOf(n)
      const root = merkleRoot(leaves)
      for (let i = 0; i < n; i++) {
        const proof = inclusionProof(leaves, i)
        assert.ok(proof.path.length <= Math.ceil(Math.log2(n)), `leaf ${i} of ${n}`)
        assert.equal(rootFromInclusionProof(leaves[i]!, proof), root, `leaf ${i} of ${n}`)
      }
    }
  })

  it('rejects tampered proofs', () => {
    for (const n of [2, 3, 5, 8, 13, 64]) {
      const leaves = leavesOf(n)
      const root = merkleRoot(leaves)
      for (let i = 0; i < n; i++) {
        const proof = inclusionProof(leaves, i)
        const label = `leaf ${i} of ${n}`
        assert.equal(verifyInclusion(flip(leaves[i]!), proof, root), false, `${label}: another leaf`)
        for (let j = 0; j < proof.path.length; j++) {
          const path = proof.path.map((h, k) => (k === j ? flip(h) : h))
          assert.equal(verifyInclusion(leaves[i]!, { ...proof, path }, root), false, `${label}: hash ${j} changed`)
        }
        assert.equal(verifyInclusion(leaves[i]!, { ...proof, path: proof.path.slice(1) }, root), false, `${label}: a hash missing`)
        assert.equal(verifyInclusion(leaves[i]!, { ...proof, path: [...proof.path, root] }, root), false, `${label}: a hash too many`)
        assert.equal(verifyInclusion(leaves[i]!, { ...proof, index: (i + 1) % n }, root), false, `${label}: another index`)
        // The size is bound by the signatures over (root, size): a proof that also fits a larger tree still leads to this root only.
        const resized = rootFromInclusionProof(leaves[i]!, { ...proof, size: n + 1 })
        assert.ok(resized === undefined || resized === root, `${label}: another size`)
        assert.equal(verifyInclusion(leaves[i]!, proof, flip(root)), false, `${label}: another root`)
      }
    }
  })

  it('refuses proofs that cannot be right whatever the hashes', () => {
    const leaves = leavesOf(4)
    const proof = inclusionProof(leaves, 1)
    assert.equal(rootFromInclusionProof(leaves[1]!, { ...proof, index: 4 }), undefined)
    assert.equal(rootFromInclusionProof(leaves[1]!, { ...proof, index: -1 }), undefined)
    assert.equal(rootFromInclusionProof(leaves[1]!, { ...proof, size: 0 }), undefined)
    assert.equal(rootFromInclusionProof(leaves[1]!, { ...proof, path: ['0x12'] }), undefined)
    assert.equal(rootFromInclusionProof('not a hash', proof), undefined)
    assert.throws(() => inclusionProof(leaves, 4), /no leaf 4 in a tree of 4/)
  })

  it('keeps leaves and internal nodes apart', () => {
    const [a, b] = leavesOf(2) as [MerkleHash, MerkleHash]
    const node = nodeHash(a, b)
    // The two child hashes, presented as the data of a leaf, do not give the node.
    assert.notEqual(leafHash(Buffer.concat([Buffer.from(a.slice(2), 'hex'), Buffer.from(b.slice(2), 'hex')])), node)
    assert.equal(merkleRoot([a, b]), node)
    assert.equal(isMerkleHash(node), true)
    assert.equal(isMerkleHash(node.toUpperCase()), false)
  })
})

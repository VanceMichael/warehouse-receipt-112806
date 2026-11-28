import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { B, freshService, M, P, S, W } from './helpers.mjs'

const fixture = name =>
  JSON.parse(readFileSync(new URL('../fixtures/' + name + '.json', import.meta.url), 'utf8'))

test('fixtures/pledges.json 的质押、解押和复检通知可在服务上重放', () => {
  const service = freshService()
  for (const step of fixture('pledges')) {
    if (step.event === 'grade_withdrawn') {
      const result = service.withdrawEvidence(step.evidence, {
        revision: step.revision, scope: step.scope,
      }, W)
      assert.deepEqual(result.affected.sort(), ['B01'])
      continue
    }
    if (step.action === 'hold') {
      const pledge = service.createPledge({ pledge: step.pledge, bags: step.bags }, P)
      assert.equal(pledge.status, 'active')
      assert.deepEqual(pledge.bags, step.bags)
    } else if (step.action === 'release') {
      const released = service.releasePledge(step.pledge, { bags: step.bags }, P)
      assert.deepEqual(released.released, step.bags)
      assert.equal(service.getPledge(step.pledge).status, 'released')
    }
  }
  // 解押后的 B02 可重新入市；复检影响的 B01 仍停用。
  const transfer = service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 5000, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'PF', bags: ['B02'],
  }, M)
  assert.equal(transfer.status, 'draft')
  assert.equal(service.scan('QR101').canHandover, false)
})

test('fixtures/pickups.json 的委托条件能直接落到转让与结算', () => {
  const pickupTerms = fixture('pickups')
  const service = freshService()
  const split = service.splitBag('B01', {
    parts: [
      { bag: 'B01A', g: 2500, code: 'QR121' },
      { bag: 'B01B', g: 4900, code: 'QR122' },
    ],
    lossG: 100,
  }, W)
  assert.equal(split.parent.status, 'void')

  const draft = service.createTransfer({
    listing: pickupTerms.listing,
    seller: pickupTerms.seller,
    buyer: pickupTerms.buyer,
    grams: pickupTerms.grams,
    targetGrade: pickupTerms.targetGrade,
    fenPerKg: pickupTerms.fenPerKg,
    consignment: pickupTerms.consignment,
    bags: ['B01A', 'B01B'],
  }, M)
  // 挂牌 7500g 与整袋 7400g 不符：不接受袋外余量凑数。
  service.consentTransfer(draft.transfer, S, {
    accepted: true, grams: pickupTerms.grams, targetGrade: pickupTerms.targetGrade,
  })
  service.consentTransfer(draft.transfer, B, {
    accepted: true, grams: pickupTerms.grams, targetGrade: pickupTerms.targetGrade,
  })
  assert.throws(() => service.acceptTransfer(draft.transfer, {}, M),
    error => error.code === 'WEIGHT_NOT_WHOLE_BAGS')
})

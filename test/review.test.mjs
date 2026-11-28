import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agreeAndAccept, B, freshService, M, S, splitB01, W } from './helpers.mjs'

test('嵌套拆袋：原始母袋码能追到最终有效袋', () => {
  const service = freshService()
  splitB01(service)
  // B01A 2500 -> B01A1 1200 + B01A2 1300
  service.splitBag('B01A', {
    parts: [
      { bag: 'B01A1', g: 1200, code: 'QR131' },
      { bag: 'B01A2', g: 1300, code: 'QR132' },
    ],
  }, W)
  const scan = service.scan('QR101')
  assert.equal(scan.credential, 'superseded')
  assert.equal(scan.canHandover, false)
  assert.deepEqual(scan.successors.map(item => item.code).sort(), ['QR122', 'QR131', 'QR132'])
  // 子袋的 lineage 一直保留到原始母袋。
  const leaf = service.scan('QR131')
  assert.deepEqual(leaf.origin.lineage.map(item => item.bag), ['B01', 'B01A', 'B01A1'])
  assert.equal(leaf.origin.lineage[0].test, 'T7') // 原称重凭证
  assert.equal(leaf.canHandover, true)
})

test('库内复检停袋后，仓库复核放行才能重新提货；复核记录不改原扫描历史', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  service.withdrawEvidence('T7', { revision: 2 }, W)
  assert.throws(() => service.loadPickup(pickup.pickup, {
    manifest: 'MAN11', carrier: 'C1', bags: ['B01A'],
  }, W), error => error.code === 'BAG_BLOCKED')

  const restored = service.reviewBag('B01A', { decision: 'restore', note: '复称后恢复' }, W)
  assert.equal(restored.bag.status, 'in_stock')
  assert.equal(restored.bag.blocked, null)
  assert.ok(restored.bag.codeHistory.some(item => item.reason === 'warehouse_review'))
  assert.equal(service.getPickup(pickup.pickup).lines.find(line => line.bag === 'B01A').state, 'pending')
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN12', carrier: 'C1', bags: ['B01A'],
  }, W)
  assert.equal(load.status, 'loaded')
})

test('复核可以选择隔离，隔离袋不能转让或提货', () => {
  const service = freshService()
  splitB01(service)
  service.withdrawEvidence('T7', { revision: 2, scope: ['B01B'] }, W)
  const q = service.reviewBag('B01B', { decision: 'quarantine', note: '待处理' }, W)
  assert.equal(q.bag.status, 'quarantine')
  assert.equal(service.scan('QR122').canHandover, false)
  assert.throws(() => service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 4900, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'PQ', bags: ['B01B'],
  }, M), error => error.code === 'BAG_QUARANTINED')
})

test('复核可改挂新的检验证据，但新证据必须覆盖该袋且称重一致', () => {
  const service = freshService()
  splitB01(service)
  service.withdrawEvidence('T7', { revision: 2, scope: ['B01A'] }, W)
  service.registerTest({
    id: 'T30', bag: 'B01A', lot: 'LOT7', grade: 'B', scope: ['B01A'], weighedG: 2500, revision: 1,
  })
  assert.throws(() => service.reviewBag('B02', { decision: 'regrade', test: 'T30' }, W),
    error => error.code === 'NOT_BLOCKED')
  const regraded = service.reviewBag('B01A', { decision: 'regrade', test: 'T30' }, W)
  assert.equal(regraded.bag.grade, 'B')
  assert.equal(regraded.bag.test, 'T30')
  assert.equal(regraded.bag.status, 'in_stock')
  assert.equal(service.scan('QR121').bag.grade, 'B')
})

test('非仓库角色不能复核停用袋', () => {
  const service = freshService()
  splitB01(service)
  service.withdrawEvidence('T7', { revision: 2 }, W)
  assert.throws(() => service.reviewBag('B01A', { decision: 'restore' }, M),
    error => error.code === 'FORBIDDEN')
  assert.throws(() => service.reviewBag('B01A', { decision: 'restore' }, S),
    error => error.code === 'FORBIDDEN')
})

test('装车后复检使该装车单的结算挂起，直到仓库复核确认', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN13', carrier: 'C1', bags: ['B01'],
  }, W)
  service.acceptDelivery(load.load, {}, W)
  service.withdrawEvidence('T7', { revision: 2 }, W)
  assert.throws(() => service.releaseSettlement({ load: load.load }, M), error => {
    assert.equal(error.code, 'DELIVERY_UNDER_REVIEW')
    assert.deepEqual(error.details.bags, ['B01'])
    return true
  })
  // 仓库复核后仍保留已交割状态，但解除挂起。
  const reviewed = service.reviewBag('B01', { decision: 'restore', note: '与收货方核对无误' }, W)
  assert.equal(reviewed.bag.status, 'delivered')
  const settlement = service.releaseSettlement({ load: load.load }, M)
  assert.equal(settlement.amountFen, 60000)
})

test('仓库可以确认装车后复检通知，通知只能确认一次', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN14', carrier: 'C1', bags: ['B01'],
  }, W)
  service.acceptDelivery(load.load, {}, W)
  const result = service.withdrawEvidence('T7', { revision: 2 }, W)
  const noticeId = result.notices[0].id
  const ack = service.reviewNotice(noticeId, { note: '已联系收货方' }, W)
  assert.equal(ack.acknowledged, true)
  assert.equal(ack.acknowledgedNote, '已联系收货方')
  assert.equal(service.scan('QR101').notices.length, 0)
  assert.throws(() => service.reviewNotice(noticeId, {}, W),
    error => error.code === 'NOTICE_ACKNOWLEDGED')
})

test('原码永不成为已拆分货的第二份可提凭证', () => {
  const service = freshService()
  splitB01(service)
  const draft = service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 7400, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'PD', bags: ['B01A', 'B01B'],
  }, M)
  service.consentTransfer(draft.transfer, S, { accepted: true, grams: 7400, targetGrade: 'A' })
  service.consentTransfer(draft.transfer, B, { accepted: true, grams: 7400, targetGrade: 'A' })
  const transfer = service.acceptTransfer(draft.transfer, {}, M)
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN15', carrier: 'C1', bags: ['B01A'],
  }, W)
  service.acceptDelivery(load.load, {}, W)
  const parent = service.scan('QR101')
  assert.equal(parent.credential, 'superseded')
  assert.equal(parent.bag.status, 'void')
  assert.equal(parent.bag.transfer, null)
  // 原码不能拉起第二张提货单，也不能再被买卖。
  assert.throws(() => service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 7500, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'PX', bags: ['B01'],
  }, M), error => error.code === 'BAG_SUPERSEDED')
  assert.throws(() => service.createPickup({ transfer: transfer.transfer, bags: ['B01'] }, B),
    error => error.code === 'NOT_ALLOCATED')
})

test('改等级不能悄悄破坏已接受转让的验收等级', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  service.registerTest({
    id: 'T31', bag: 'B01', lot: 'LOT7', grade: 'B', scope: ['B01'], weighedG: 7500, revision: 1,
  })
  // 制造一个可复核状态：先由复检停袋，再尝试改挂等级。
  service.withdrawEvidence('T7', { revision: 2 }, W)
  assert.throws(() => service.reviewBag('B01', { decision: 'regrade', test: 'T31' }, W), error => {
    assert.equal(error.code, 'REGRADE_CONFLICTS_TRANSFER')
    assert.equal(error.details.transfer, transfer.transfer)
    return true
  })
})

test('结算单可以按编号查询，金额与装车袋一致', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN16', carrier: 'C1', bags: ['B01'],
  }, W)
  service.acceptDelivery(load.load, {}, W)
  const settlement = service.releaseSettlement({ load: load.load }, M)
  const fetched = service.getSettlement(settlement.id)
  assert.equal(fetched.amountFen, 60000)
  assert.deepEqual(fetched.perBag.map(item => item.bag), ['B01'])
  assert.equal(service.getLoad(load.load).settlement, settlement.id)
})

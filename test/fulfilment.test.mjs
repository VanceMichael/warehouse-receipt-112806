import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agreeAndAccept, B, freshService, M, S, splitB01, W } from './helpers.mjs'

test('提货只接受已接受转让下的在库整袋', () => {
  const service = freshService()
  const draft = service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 7500, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'P20', bags: ['B01'],
  }, M)
  assert.throws(() => service.createPickup({ transfer: draft.transfer }, B),
    error => error.code === 'TRANSFER_NOT_ACCEPTED')
  service.consentTransfer(draft.transfer, S, { accepted: true, grams: 7500, targetGrade: 'A' })
  service.consentTransfer(draft.transfer, B, { accepted: true, grams: 7500, targetGrade: 'A' })
  const accepted = service.acceptTransfer(draft.transfer, {}, M)
  assert.throws(() => service.createPickup({ transfer: accepted.transfer, bags: ['B02'] }, B),
    error => error.code === 'NOT_ALLOCATED')
  assert.throws(() => service.createPickup({ transfer: accepted.transfer, bags: ['B01'] }, S),
    error => error.code === 'FORBIDDEN')
})

test('库内复检否定等级：停该袋与同证据子袋，独立袋仍可出库', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, targetGrade: 'A', bags: ['B01A', 'B01B'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const result = service.withdrawEvidence('T7', {
    revision: 2, scope: ['B01'], reason: 'grade_withdrawn',
  }, W)
  assert.deepEqual(result.blocked.map(item => item.bag).sort(), ['B01A', 'B01B'])
  assert.deepEqual(result.affected.sort(), ['B01', 'B01A', 'B01B'])
  const blockedScan = service.scan('QR121')
  assert.equal(blockedScan.canHandover, false)
  assert.ok(blockedScan.needsWarehouseConfirmation.some(item => item.field === 'inspection'))
  assert.throws(() => service.loadPickup(pickup.pickup, {
    manifest: 'MAN1', carrier: 'C1', bags: ['B01A'],
  }, W), error => error.code === 'BAG_BLOCKED')

  // 未被同一证据覆盖的 B02 仍可正常转让与出库。
  const other = agreeAndAccept(service, {
    seller: S, buyer: B, grams: 5000, targetGrade: 'A',
    consignment: 'P10', bags: ['B02'],
  })
  assert.equal(other.status, 'accepted')
  const independent = service.createPickup({ transfer: other.transfer }, B)
  const load = service.loadPickup(independent.pickup, {
    manifest: 'MAN2', carrier: 'C1', bags: ['B02'],
  }, W)
  assert.equal(load.status, 'loaded')
})

test('复检 scope 只限一袋时，同证据的其他子袋不被误停', () => {
  const service = freshService()
  splitB01(service)
  const result = service.withdrawEvidence('T7', { revision: 2, scope: ['B01A'] }, W)
  assert.deepEqual(result.blocked.map(item => item.bag), ['B01A'])
  assert.equal(service.getBag('B01B').status, 'in_stock')
  assert.equal(service.scan('QR122').canHandover, true)
})

test('复检 revision 必须前进，重复否定不重复登记', () => {
  const service = freshService()
  splitB01(service)
  assert.throws(() => service.withdrawEvidence('T7', { revision: 1 }, W),
    error => error.code === 'REVISION_STALE')
  service.withdrawEvidence('T7', { revision: 2 }, W)
  assert.throws(() => service.withdrawEvidence('T7', { revision: 3 }, W),
    error => error.code === 'TEST_WITHDRAWN')
})

test('装车清单可以少于提单，缺袋不算完成交割也不释放对应金额', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN9', carrier: 'C1', bags: ['B01A'],
  }, W)
  assert.equal(load.partial, true)
  assert.equal(service.getPickup(pickup.pickup).pendingG, 4900)
  const accepted = service.acceptDelivery(load.load, { manifest: 'MAN9' }, W)
  assert.equal(accepted.complete, false)
  assert.equal(accepted.missingG, 4900)
  const settlement = service.releaseSettlement({ load: load.load }, M)
  assert.equal(settlement.amountFen, 20000) // 2500g * 8 分/g
  assert.deepEqual(settlement.perBag.map(item => item.bag), ['B01A'])
  assert.throws(() => service.releaseSettlement({ load: load.load }, M),
    error => error.code === 'ALREADY_SETTLED')
})

test('装车清单回传与提单不符时拒绝交割', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN3', carrier: 'C1', bags: ['B01'],
  }, W)
  assert.throws(() => service.acceptDelivery(load.load, { manifest: 'OTHER' }, W),
    error => error.code === 'MANIFEST_MISMATCH')
})

test('结算前必须有仓库确认的实物交割，且金额对应已交付袋', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN4', carrier: 'C1', bags: ['B01'],
  }, W)
  assert.throws(() => service.releaseSettlement({ load: load.load }, M),
    error => error.code === 'DELIVERY_NOT_ACCEPTED')
  service.acceptDelivery(load.load, {}, W)
  const settlement = service.releaseSettlement({ load: load.load }, M)
  assert.equal(settlement.amountFen, 60000)
})

test('装车后复检影响已交接袋：保留原扫描记录并通知实际收货方', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN5', carrier: 'C1', bags: ['B01'],
  }, W)
  const result = service.withdrawEvidence('T7', { revision: 2 }, W)
  assert.equal(result.blocked.length, 0)
  assert.deepEqual(result.flagged.map(item => item.bag), ['B01'])
  const notice = result.notices[0]
  assert.equal(notice.receiver, 'C1')
  assert.equal(notice.buyer, 'H5')
  const scan = service.scan('QR101')
  assert.equal(scan.canHandover, false)
  assert.ok(scan.notices.some(item => item.id === notice.id))
  assert.ok(scan.needsWarehouseConfirmation.some(item => item.field === 'loaded_inspection'))
  // 原扫描记录仍在，能定位到袋、装车单与收货方。
  assert.equal(scan.bag.load, load.load)
  assert.equal(scan.bag.receiver, 'C1')
  const history = service.getBag('B01').codeHistory
  assert.ok(history.some(item => item.reason === 'loaded' && item.manifest === 'MAN5'))
  assert.equal(service.listNotices({ receiver: 'C1' }).length, 1)
  assert.equal(service.listNotices({ receiver: 'C1' })[0].acknowledged, false)
})

test('未交付部分经买方确认可以换袋，重量必须一致', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  service.createPickup({ transfer: transfer.transfer }, B)
  // 复检只否定 B01A；B01B 仍可正常换出。
  service.withdrawEvidence('T7', { revision: 2, scope: ['B01A'] }, W)
  // B02 5000 -> B02A 4900, warehouse-registered loss 100.
  service.splitBag('B02', {
    parts: [{ bag: 'B02A', g: 4900, code: 'QR201' }],
    lossG: 100,
    lossReason: '仓库复称损耗',
  }, W)
  // B03 等级 B，不能作为 A 单的替换袋。
  assert.throws(() => service.replaceBags(transfer.transfer, {
    removeBags: ['B01B'], addBags: ['B03'], buyerAccepted: true,
  }, B), error => error.code === 'GRADE_MISMATCH')
  // 另建一袋 A 级、重量不同的可替换袋，验证重量必须一致。
  service.registerTest({
    id: 'T20', bag: 'B20', lot: 'LOT7', grade: 'A', scope: ['B20'], weighedG: 6000, revision: 1,
  })
  service.addBag({ bag: 'B20', lot: 'LOT7', g: 6000, grade: 'A', test: 'T20', owner: 'H1', code: 'QR200' })
  assert.throws(() => service.replaceBags(transfer.transfer, {
    removeBags: ['B01B'], addBags: ['B20'], buyerAccepted: true,
  }, B), error => error.code === 'REPLACEMENT_WEIGHT_MISMATCH')
  // 被复检停用的 B01A 可以被换出（它本来就不能交付），但换入袋必须是
  // 仓库确认合格、重量一致的整袋；这里先用一个未登记损耗的袋子验证守恒。
  assert.throws(() => service.replaceBags(transfer.transfer, {
    removeBags: ['B01A'], addBags: ['B03'], buyerAccepted: true,
  }, B), error => error.code === 'GRADE_MISMATCH')
  // 买家未确认时不能换袋。
  assert.throws(() => service.replaceBags(transfer.transfer, {
    removeBags: ['B01B'], addBags: ['B02A'], buyerAccepted: false,
  }, B), error => error.code === 'INVALID_REQUEST')
  const swapped = service.replaceBags(transfer.transfer, {
    removeBags: ['B01B'], addBags: ['B02A'], buyerAccepted: true,
  }, B)
  assert.equal(swapped.transfer.status, 'accepted')
  assert.ok(swapped.pickup.lines.some(line => line.bag === 'B02A' && line.state === 'pending'))
  assert.equal(swapped.pickup.lines.find(line => line.bag === 'B01B').state, 'cancelled')
})

test('换袋与取消都必须由买家明确确认，已装车袋不可动', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  service.loadPickup(pickup.pickup, {
    manifest: 'MAN6', carrier: 'C1', bags: ['B01A'],
  }, W)
  assert.throws(() => service.cancelRemainder(transfer.transfer, { buyerConfirmed: true, bags: ['B01A'] }, B),
    error => error.code === 'BAG_DELIVERED')
  const cancelled = service.cancelRemainder(transfer.transfer, {
    buyerConfirmed: true, bags: ['B01B'],
  }, B)
  assert.deepEqual(cancelled.cancelled, ['B01B'])
  assert.equal(cancelled.transfer.status, 'partial')
  assert.equal(service.getBag('B01B').status, 'in_stock')
})

test('未交付部分取消后无在途袋，结算仍以已交割袋为限', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN7', carrier: 'C1', bags: ['B01A'],
  }, W)
  service.acceptDelivery(load.load, {}, W)
  const settlement = service.releaseSettlement({ load: load.load }, M)
  const cancelled = service.cancelRemainder(transfer.transfer, { buyerConfirmed: true }, B)
  assert.deepEqual(cancelled.cancelled, ['B01B'])
  assert.equal(settlement.amountFen, 20000)
  // 历史已交割金额固定，取消剩余并不回溯减少。
  assert.equal(cancelled.transfer.settledFen, 20000)
})

test('结算金额按实际克数逐袋计，合计分向下取整', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, {
    grams: 4000, targetGrade: 'B', fenPerKg: 3333, consignment: 'P33', bags: ['B03'],
  })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN8', carrier: 'C1', bags: ['B03'],
  }, W)
  service.acceptDelivery(load.load, {}, W)
  const settlement = service.releaseSettlement({ load: load.load }, M)
  assert.equal(settlement.amountFen, 13332) // 4000g * 3333 分/kg = 13332 分
  assert.equal(settlement.perBag[0].amountMilliFen, 13332000)
})

test('短装后可以补装其余袋，并分别交割结算', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)

  const first = service.loadPickup(pickup.pickup, {
    manifest: 'MAN-A', carrier: 'C1', bags: ['B01A'],
  }, W)
  const firstDelivery = service.acceptDelivery(first.load, {}, W)
  assert.equal(firstDelivery.complete, false)
  const firstSettlement = service.releaseSettlement({ load: first.load }, M)

  // 提货单仍有未装袋，补装必须在同一张提货单下完成。
  assert.equal(service.getPickup(pickup.pickup).status, 'partial')
  const second = service.loadPickup(pickup.pickup, {
    manifest: 'MAN-B', carrier: 'C1', bags: ['B01B'],
  }, W)
  assert.equal(second.partial, false)
  const secondDelivery = service.acceptDelivery(second.load, {}, W)
  assert.equal(secondDelivery.complete, true)
  assert.equal(secondDelivery.transfer.status, 'fulfilled')
  const secondSettlement = service.releaseSettlement({ load: second.load }, M)

  assert.equal(firstSettlement.amountFen, 20000)
  assert.equal(secondSettlement.amountFen, 39200)
  // 同一袋不能重复装车。
  assert.throws(() => service.loadPickup(pickup.pickup, {
    manifest: 'MAN-C', carrier: 'C1', bags: ['B01A'],
  }, W), error => error.code === 'PICKUP_CLOSED' || error.code === 'BAG_ALREADY_LOADED')
})

test('重贴码同步未完成提货行，避免按旧码找不到袋', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const pickup = service.createPickup({ transfer: transfer.transfer }, B)
  service.retagBag('B01', { code: 'QR-new' }, W)
  assert.equal(service.getPickup(pickup.pickup).lines[0].code, 'QR-new')
  assert.equal(service.scan('QR101').canHandover, false)
  assert.equal(service.scan('QR-new').canHandover, false) // 已在提货单中
  const load = service.loadPickup(pickup.pickup, {
    manifest: 'MAN-R', carrier: 'C1', bags: ['B01'],
  }, W)
  assert.deepEqual(load.bags.map(item => item.code), ['QR-new'])
})

test('复检停用的未交付袋可由买家确认取消，取消后仍保持停用不能转卖', () => {
  const service = freshService()
  splitB01(service)
  const transfer = agreeAndAccept(service, { grams: 7400, bags: ['B01A', 'B01B'] })
  service.createPickup({ transfer: transfer.transfer }, B)
  service.withdrawEvidence('T7', { revision: 2, scope: ['B01A'] }, W)

  // 买家先取消被停用的 B01A，另一袋 B01B 仍可正常履行。
  const cancelled = service.cancelRemainder(transfer.transfer, {
    buyerConfirmed: true, bags: ['B01A'],
  }, B)
  assert.deepEqual(cancelled.cancelled, ['B01A'])
  assert.equal(cancelled.transfer.status, 'partial')
  const bag = service.getBag('B01A')
  assert.equal(bag.transfer, null)
  assert.equal(bag.pickup, null)
  // 取消不等于解停：仓库复核前仍不能再次入市。
  assert.equal(bag.status, 'blocked')
  assert.throws(() => service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 2500, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'PC', bags: ['B01A'],
  }, M), error => error.code === 'BAG_BLOCKED')
  // 未被取消的 B01B 仍在转让与提货单中，可以正常装车。
  const load = service.loadPickup(cancelled.transfer.bags.length ? service.getBag('B01B').pickup : '', {
    manifest: 'MAN-CAN', carrier: 'C1', bags: ['B01B'],
  }, W)
  assert.equal(load.status, 'loaded')
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agreeAndAccept, B, freshService, M, P, S, W } from './helpers.mjs'

test('入库称重凭证与袋重不一致时拒绝登记', () => {
  const service = freshService()
  service.registerTest({
    id: 'T99', bag: 'BX1', lot: 'LOT7', grade: 'A', scope: ['BX1'],
    weighedG: 7500, revision: 1,
  })
  assert.throws(() => service.addBag({
    bag: 'BX1', lot: 'LOT7', g: 7600, grade: 'A', test: 'T99', owner: 'H1', code: 'QRX1',
  }), error => error.code === 'WEIGHT_MISMATCH')
})

test('拆袋必须守恒：未登记损耗的差额不能挂牌', () => {
  const service = freshService()
  assert.throws(() => service.splitBag('B01', {
    parts: [{ bag: 'B01A', g: 5000, code: 'QR901' }],
  }, W), error => {
    assert.equal(error.code, 'SPLIT_NOT_BALANCED')
    assert.deepEqual(error.details, { parentG: 7500, partsG: 5000, lossG: 0, differenceG: 2500 })
    return true
  })
})

test('拆袋由仓库执行，子袋继承称重凭证与检验范围，母袋原码失效', () => {
  const service = freshService()
  const result = service.splitBag('B01', {
    parts: [
      { bag: 'B01A', g: 2500, code: 'QR121' },
      { bag: 'B01B', g: 4900, code: 'QR122' },
    ],
    lossG: 100,
    lossReason: '破碎',
  }, W)
  assert.equal(result.parent.status, 'void')
  assert.deepEqual(result.children.map(child => child.bag), ['B01A', 'B01B'])
  assert.equal(result.split.test, 'T7')
  assert.equal(result.split.lossG, 100)
  for (const child of result.children) {
    assert.equal(child.test, 'T7')
    assert.equal(child.parent, 'B01')
    assert.equal(child.grove, 'G7')
  }
  const parentScan = service.scan('QR101')
  assert.equal(parentScan.credential, 'superseded')
  assert.equal(parentScan.canHandover, false)
  assert.deepEqual(parentScan.successors.map(item => item.code), ['QR121', 'QR122'])
  const childScan = service.scan('QR121')
  assert.equal(childScan.canHandover, true)
  assert.equal(childScan.origin.test.test, 'T7')
  assert.ok(childScan.needsWarehouseConfirmation.some(item => item.field === 'split'))
})

test('只有仓库可以拆袋，且已质押的袋不能拆', () => {
  const service = freshService()
  assert.throws(() => service.splitBag('B01', {
    parts: [{ bag: 'B01A', g: 7500, code: 'QR901' }],
  }, M), error => error.code === 'FORBIDDEN')
  service.createPledge({ pledge: 'L3', bags: ['B01'] }, P)
  assert.throws(() => service.splitBag('B01', {
    parts: [{ bag: 'B01A', g: 7500, code: 'QR901' }],
  }, W), error => error.code === 'BAG_PLEDGED')
})

test('已质押的袋不能同时转让或提货；解押只解除限制', () => {
  const service = freshService()
  service.createPledge({ pledge: 'L2', bags: ['B01'] }, P)
  assert.throws(() => service.createTransfer({ listing: 'M6', bags: ['B01'] }, M),
    error => error.code === 'BAG_PLEDGED')
  const released = service.releasePledge('L2', { bags: ['B01'] }, P)
  assert.deepEqual(released.released, ['B01'])
  assert.equal(service.getBag('B01').pledge, null)
  assert.ok(released.note.includes('以仓库记录为准'))
  const transfer = agreeAndAccept(service, { listing: 'M6', bags: ['B01'] })
  assert.equal(transfer.status, 'accepted')
})

test('解押后仓库记录仍是重量与袋码的唯一依据', () => {
  const service = freshService()
  service.createPledge({ pledge: 'L4', bags: ['B01'] }, P)
  service.releasePledge('L4', {}, P)
  const record = service.warehouseRecord(service.findBag('B01'))
  assert.equal(record.g, 7500)
  assert.deepEqual(record.codeHistory.map(item => item.reason), ['intake', 'pledge_release'])
  assert.equal(record.split, null)
})

test('转让按整袋履行：账面余量不能凑足约定重量', () => {
  const service = freshService()
  // B01 (7500) + B02 (5000) + B03 (4000) 都不是恰好 10000；只有整袋组合才合法。
  const draft = service.createTransfer({ listing: 'M6', bags: ['B01'] }, M)
  service.consentTransfer(draft.transfer, S, { accepted: true, grams: 7500, targetGrade: 'A' })
  service.consentTransfer(draft.transfer, B, { accepted: true, grams: 7500, targetGrade: 'A' })
  // 把约定重量改大再接受，不允许用账面余量补足。
  const transfer = service.findTransfer(draft.transfer)
  transfer.grams = 8000
  assert.throws(() => service.acceptTransfer(draft.transfer, {}, M), error => {
    assert.equal(error.code.WEIGHT_NOT_WHOLE_BAGS ?? error.code, 'WEIGHT_NOT_WHOLE_BAGS')
    assert.deepEqual(error.details, { agreedG: 8000, bagsG: 7500, differenceG: 500 })
    return true
  })
})

test('市场接受前必须有买卖双方对明确克重和等级的同意', () => {
  const service = freshService()
  const draft = service.createTransfer({ listing: 'M6', bags: ['B01'] }, M)
  assert.equal(draft.status, 'draft')
  assert.throws(() => service.acceptTransfer(draft.transfer, {}, M), error => error.code === 'CONSENTS_MISSING')
  assert.throws(() => service.consentTransfer(draft.transfer, S, { accepted: true, grams: 7400, targetGrade: 'A' }),
    error => error.code === 'CONSENT_TERMS_MISMATCH')
  service.consentTransfer(draft.transfer, S, { accepted: true, grams: 7500, targetGrade: 'A' })
  assert.throws(() => service.acceptTransfer(draft.transfer, {}, M), error => error.code === 'CONSENTS_MISSING')
})

test('同一袋不能被两份转让同时占用', () => {
  const service = freshService()
  agreeAndAccept(service, { listing: 'M6', bags: ['B01'] })
  // 第二份转让在草拟阶段就被拒绝，不会形成双重占用。
  assert.throws(() => service.createTransfer({
    seller: 'H1', buyer: 'H9', grams: 7500, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'P9', bags: ['B01'],
  }, M), error => error.code === 'BAG_ALLOCATED')
})

test('同一袋货可一部分卖掉、一部分留下质押', () => {
  const service = freshService()
  service.splitBag('B01', {
    parts: [
      { bag: 'B01A', g: 3000, code: 'QR121' },
      { bag: 'B01B', g: 4500, code: 'QR122' },
    ],
  }, W)
  const transfer = agreeAndAccept(service, { grams: 3000, bags: ['B01A'] })
  assert.equal(transfer.status, 'accepted')
  const pledge = service.createPledge({ pledge: 'L8', bags: ['B01B'] }, P)
  assert.equal(pledge.status, 'active')
  assert.equal(service.scan('QR121').canHandover, false) // 已在转让中
  assert.equal(service.scan('QR122').canHandover, false) // 仍在质押中
  assert.equal(service.scan('QR122').bag.pledge, 'L8')
  assert.throws(() => service.createTransfer({
    seller: 'H1', buyer: 'H5', grams: 4500, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'PL', bags: ['B01B'],
  }, M), error => error.code === 'BAG_PLEDGED')
  assert.throws(() => service.createPickup({ transfer: transfer.transfer, bags: ['B01B'] }, B),
    error => error.code === 'NOT_ALLOCATED')
})

test('已被特定交易占用的袋，其他买家扫描时不能显示可交接', () => {
  const service = freshService()
  const transfer = agreeAndAccept(service, { grams: 7500, bags: ['B01'] })
  const scan = service.scan('QR101')
  assert.equal(scan.canHandover, false)
  assert.ok(scan.needsWarehouseConfirmation.some(item => item.field === 'reservation'))
  assert.equal(scan.needsWarehouseConfirmation.find(item => item.field === 'reservation').transfer, transfer.transfer)
})

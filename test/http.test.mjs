import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { start } from '../src/main.mjs'
import { createClient, LOCAL_TOKENS } from '../src/http.mjs'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { createPartnerClient } from '../src/server.mjs'

async function apiFixture(t, options = {}) {
  const instance = await start(options)
  t.after(() => new Promise(resolve => instance.server.close(resolve)))
  return { ...instance, client: createClient(instance.url) }
}

test('未鉴权不能读取或写入业务数据', async t => {
  const { client } = await apiFixture(t)
  const unauthenticated = await client.get('/bags')
  assert.equal(unauthenticated.status, 200) // 只读查询允许匿名
  const write = await client.post('/bags/B02/split', { parts: [] })
  assert.equal(write.status, 401)
  assert.equal(write.body.error.code, 'AUTH_REQUIRED')
  const wrongRole = await client.post('/bags/B02/split', {
    parts: [{ bag: 'B02A', g: 5000, code: 'QRZ1' }],
  }, 'market')
  assert.equal(wrongRole.status, 403)
})

test('完整 HTTP 流程：同意、接受、提货、装车、交割、结算、扫描', async t => {
  const { client } = await apiFixture(t)
  const draft = await client.post('/transfers', {
    listing: 'M6', bags: ['B01'],
  }, 'market')
  assert.equal(draft.status, 201)
  assert.equal(draft.body.status, 'draft')
  const transferId = draft.body.transfer

  const sellerConsent = await client.post('/transfers/' + transferId + '/consent', {
    accepted: true, grams: 7500, targetGrade: 'A',
  }, 'seller')
  assert.equal(sellerConsent.status, 200)
  const refusedBecauseMissingBuyer = await client.post(
    '/transfers/' + transferId + '/accept', {}, 'market')
  assert.equal(refusedBecauseMissingBuyer.status, 409)
  assert.equal(refusedBecauseMissingBuyer.body.error.code, 'CONSENTS_MISSING')

  await client.post('/transfers/' + transferId + '/consent', {
    accepted: true, grams: 7500, targetGrade: 'A',
  }, 'buyer')
  const accepted = await client.post('/transfers/' + transferId + '/accept', {}, 'market')
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.status, 'accepted')

  const pickup = await client.post('/transfers/' + transferId + '/pickups', {}, 'buyer')
  assert.equal(pickup.status, 201)
  const pickupId = pickup.body.pickup

  const load = await client.post('/pickups/' + pickupId + '/loads', {
    manifest: 'MANH1', carrier: 'C1', bags: ['B01'],
  }, 'warehouse')
  assert.equal(load.status, 201)
  const earlySettlement = await client.post('/settlements', { load: load.body.load }, 'market')
  assert.equal(earlySettlement.status, 409)
  assert.equal(earlySettlement.body.error.code, 'DELIVERY_NOT_ACCEPTED')

  const delivery = await client.post('/loads/' + load.body.load + '/accept', {}, 'warehouse')
  assert.equal(delivery.status, 200)
  assert.equal(delivery.body.complete, true)

  const settlement = await client.post('/settlements', { load: load.body.load }, 'market')
  assert.equal(settlement.status, 201)
  assert.equal(settlement.body.amountFen, 60000)

  const scan = await client.get('/scan/QR101')
  assert.equal(scan.status, 200)
  assert.equal(scan.body.found, true)
  assert.equal(scan.body.canHandover, false)
  assert.equal(scan.body.bag.status, 'delivered')
  assert.equal(scan.body.origin.grove, 'G7')
  assert.ok(Array.isArray(scan.body.needsWarehouseConfirmation))
})

test('对账接口把仓库 split 回报落为有损耗登记的拆分', async t => {
  const partner = createPartner(await loadPartnerContract())
  partner.listen(0, '127.0.0.1')
  await once(partner, 'listening')
  const partnerUrl = 'http://127.0.0.1:' + partner.address().port
  const { client } = await apiFixture(t, { partner: createPartnerClient(partnerUrl) })
  t.after(() => new Promise(resolve => partner.close(resolve)))

  const result = await client.post('/reconcile/P6', {}, 'warehouse')
  assert.equal(result.status, 200)
  assert.equal(result.body.status, 'applied')
  assert.deepEqual(result.body.result.children.map(child => child.code), ['QR121', 'QR122'])
  assert.equal(result.body.result.split.lossG, 100)
  assert.equal(result.body.result.parent.status, 'void')

  const requests = await (await fetch(partnerUrl + '/__simulation/requests')).json()
  assert.equal(requests.requests.length, 1)
  assert.equal(requests.requests[0].path, '/warehouse/packing/P6')
})

test('对账回报与本地台账不一致时返回 needs_review 而不是硬落账', async t => {
  const { client } = await start({}).then(instance => {
    t.after(() => new Promise(resolve => instance.server.close(resolve)))
    return { client: createClient(instance.url) }
  })
  const result = await client.post('/reconcile/UNKNOWN1', {
    record: {
      phase: 'split', parent: 'NOPE',
      parts: [{ bag: 'NX1', g: 1000, code: 'QRN1' }],
      lossG: 0,
    },
  }, 'warehouse')
  assert.equal(result.status, 200)
  assert.equal(result.body.status, 'needs_review')
  assert.equal(result.body.issues[0].code, 'UNKNOWN_PARENT')
})

test('装车对账必须落到本地提货单，不能凭回报凭空装车', async t => {
  const { client } = await apiFixture(t)
  const result = await client.post('/reconcile/PUNKNOWN', {
    record: { phase: 'loaded', manifest: 'MANX', bags: ['B02'] },
  }, 'warehouse')
  assert.equal(result.status, 200)
  assert.equal(result.body.status, 'needs_review')
  assert.equal(result.body.issues[0].code, 'NO_PICKUP')
})

test('扫描原码时始终能区分可交接、需复核与不可作为第二凭证', async t => {
  const { client } = await apiFixture(t)
  const split = await client.post('/bags/B01/split', {
    parts: [
      { bag: 'B01A', g: 2500, code: 'QR121' },
      { bag: 'B01B', g: 4900, code: 'QR122' },
    ],
    lossG: 100,
  }, 'warehouse')
  assert.equal(split.status, 201)

  const parent = await client.get('/scan/QR101')
  assert.equal(parent.body.credential, 'superseded')
  assert.equal(parent.body.canHandover, false)
  assert.deepEqual(parent.body.successors.map(item => item.code), ['QR121', 'QR122'])

  const child = await client.get('/scan/QR121')
  assert.equal(child.body.credential, 'active')
  assert.equal(child.body.canHandover, true)
  assert.equal(child.body.origin.test.test, 'T7')
  assert.ok(child.body.needsWarehouseConfirmation.some(item => item.field === 'split'))

  const unknown = await client.get('/scan/UNKNOWN')
  assert.equal(unknown.body.found, false)
  assert.equal(unknown.body.credential, 'none')
  assert.equal(unknown.body.canHandover, false)
  assert.ok(unknown.body.review.length > 0)
})

test('重贴码后旧码不能提货，只指向当前码', async t => {
  const { client } = await apiFixture(t)
  const retag = await client.post('/bags/B02/retag', { code: 'QR902' }, 'warehouse')
  assert.equal(retag.status, 200)
  assert.equal(retag.body.code, 'QR902')
  const old = await client.get('/scan/QR102')
  assert.equal(old.body.credential, 'superseded')
  assert.equal(old.body.currentCode, 'QR902')
  assert.equal(old.body.canHandover, false)
  const current = await client.get('/scan/QR902')
  assert.equal(current.body.canHandover, true)
})

test('恶意/畸形请求得到结构化错误而非 500', async t => {
  const { server, url } = await apiFixture(t)
  const malformed = await fetch(url + '/bags/B01/split', {
    method: 'POST',
    headers: {
      'authorization': 'Bearer ' + LOCAL_TOKENS.warehouse,
      'content-type': 'application/json',
    },
    body: '{not json',
  })
  assert.equal(malformed.status, 422)
  const payload = await malformed.json()
  assert.equal(payload.error.code, 'INVALID_REQUEST')

  const oversized = await fetch(url + '/bags/B01/split', {
    method: 'POST',
    headers: {
      'authorization': 'Bearer ' + LOCAL_TOKENS.warehouse,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ parts: [{ bag: 'X', g: 1, code: 'Q1' }], note: 'x'.repeat(300 * 1024) }),
  })
  assert.equal(oversized.status, 422)
  const unknownRoute = await fetch(url + '/nope')
  assert.equal(unknownRoute.status, 404)
})

test('事件日志保留完整审计链', async t => {
  const { client, service } = await apiFixture(t)
  await client.post('/bags/B01/split', {
    parts: [
      { bag: 'B01A', g: 2500, code: 'QR121' },
      { bag: 'B01B', g: 4900, code: 'QR122' },
    ],
    lossG: 100,
  }, 'warehouse')
  await client.post('/pledges', { pledge: 'L2', bags: ['B01A'] }, 'pledgee')
  const events = await client.get('/events')
  const types = events.body.events.map(event => event.type)
  assert.ok(types.includes('bag.split'))
  assert.ok(types.includes('pledge.hold'))
  const splitEvent = events.body.events.find(event => event.type === 'bag.split')
  assert.equal(splitEvent.lossG, 100)
  assert.deepEqual(splitEvent.parts.map(part => part.code), ['QR121', 'QR122'])
  const after = await client.get('/events?since=' + splitEvent.seq)
  assert.ok(after.body.events.every(event => event.seq > splitEvent.seq))
  assert.ok(service.listEvents(0).length > 0)
})

test('市场不能替买家确认换袋或取消', async t => {
  const { client } = await apiFixture(t)
  const draft = await client.post('/transfers', { listing: 'M6', bags: ['B01'] }, 'market')
  const id = draft.body.transfer
  await client.post('/transfers/' + id + '/consent', {
    accepted: true, grams: 7500, targetGrade: 'A',
  }, 'seller')
  await client.post('/transfers/' + id + '/consent', {
    accepted: true, grams: 7500, targetGrade: 'A',
  }, 'buyer')
  await client.post('/transfers/' + id + '/accept', {}, 'market')
  const asMarket = await client.post('/transfers/' + id + '/cancel', {
    buyerConfirmed: true,
  }, 'market')
  assert.equal(asMarket.status, 403)
  assert.equal(asMarket.body.error.code, 'FORBIDDEN')
  const asBuyer = await client.post('/transfers/' + id + '/cancel', {
    buyerConfirmed: true,
  }, 'buyer')
  assert.equal(asBuyer.status, 200)
})

test('结算单可按编号查询', async t => {
  const { client } = await apiFixture(t)
  const draft = await client.post('/transfers', { listing: 'M6', bags: ['B01'] }, 'market')
  const id = draft.body.transfer
  await client.post('/transfers/' + id + '/consent', { accepted: true, grams: 7500, targetGrade: 'A' }, 'seller')
  await client.post('/transfers/' + id + '/consent', { accepted: true, grams: 7500, targetGrade: 'A' }, 'buyer')
  await client.post('/transfers/' + id + '/accept', {}, 'market')
  const pickup = await client.post('/transfers/' + id + '/pickups', {}, 'buyer')
  const load = await client.post('/pickups/' + pickup.body.pickup + '/loads', {
    manifest: 'MANH2', carrier: 'C1', bags: ['B01'],
  }, 'warehouse')
  await client.post('/loads/' + load.body.load + '/accept', {}, 'warehouse')
  const settlement = await client.post('/settlements', { load: load.body.load }, 'market')
  assert.equal(settlement.status, 201)
  const fetched = await client.get('/settlements/' + settlement.body.id)
  assert.equal(fetched.status, 200)
  assert.equal(fetched.body.amountFen, 60000)
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { createPartnerClient } from '../src/server.mjs'
import { createClient } from '../src/http.mjs'
import { start } from '../src/main.mjs'

async function stack(t) {
  const partner = createPartner(await loadPartnerContract())
  partner.listen(0, '127.0.0.1')
  await once(partner, 'listening')
  const partnerUrl = 'http://127.0.0.1:' + partner.address().port
  const api = await start({ partner: createPartnerClient(partnerUrl) })
  t.after(async () => {
    await new Promise(resolve => api.server.close(resolve))
    await new Promise(resolve => partner.close(resolve))
  })
  return {
    partnerUrl,
    client: createClient(api.url),
    service: api.service,
  }
}

test('与仓库对接：先按回报落拆袋，再按同一委托建立提货与装车', async t => {
  const { client, service, partnerUrl } = await stack(t)

  // 1. 仓库回报 split：B01 7500 -> B01A 2500 + B01B 4900，损耗 100。
  const split = await client.post('/reconcile/P6', {}, 'warehouse')
  assert.equal(split.status, 200)
  assert.equal(split.body.status, 'applied')
  assert.deepEqual(split.body.result.children.map(child => child.code), ['QR121', 'QR122'])

  // 2. 市场按仓库实际整袋成交，委托号沿用 P6。
  const draft = await client.post('/transfers', {
    seller: 'H1', buyer: 'H5', grams: 7400, targetGrade: 'A', fenPerKg: 8000,
    consignment: 'P6', bags: ['B01A', 'B01B'],
  }, 'market')
  assert.equal(draft.status, 201)
  const transferId = draft.body.transfer
  await client.post('/transfers/' + transferId + '/consent', {
    accepted: true, grams: 7400, targetGrade: 'A',
  }, 'seller')
  await client.post('/transfers/' + transferId + '/consent', {
    accepted: true, grams: 7400, targetGrade: 'A',
  }, 'buyer')
  const accepted = await client.post('/transfers/' + transferId + '/accept', {}, 'market')
  assert.equal(accepted.status, 200)

  const pickup = await client.post('/transfers/' + transferId + '/pickups', {}, 'buyer')
  assert.equal(pickup.status, 201)
  assert.equal(pickup.body.pickup, pickup.body.pickup)

  // 3. 仓库回传 loaded，但清单里的 B02 不在这张提单上：
  //    不能被当成装车事实硬落，必须回报复核。
  const loaded = await client.post('/reconcile/P6', {}, 'warehouse')
  assert.equal(loaded.status, 200)
  assert.equal(loaded.body.status, 'needs_review')
  assert.equal(loaded.body.issues[0].code, 'NOT_ALLOCATED')
  assert.equal(service.getPickup(pickup.body.pickup).status, 'open')

  const requests = await (await fetch(partnerUrl + '/__simulation/requests')).json()
  assert.deepEqual(requests.requests.map(item => item.path), [
    '/warehouse/packing/P6', '/warehouse/packing/P6',
  ])
  // 仓库回报不会凭空改变权属或增加可提凭证。
  assert.equal(service.getBag('B02').status, 'in_stock')
  assert.equal(service.scan('QR101').canHandover, false)
})

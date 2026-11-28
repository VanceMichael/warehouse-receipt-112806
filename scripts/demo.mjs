#!/usr/bin/env node
/**
 * Offline walkthrough against a running instance:
 *   PARTNER_URL=http://127.0.0.1:4100 npm run demo
 *
 * It exercises the chain that the README describes: warehouse split report ->
 * market deal over whole bags -> pickup -> short load -> accepted delivery ->
 * settlement -> buyer scan, while printing each invariant as it is checked.
 */
import { createClient } from '../src/http.mjs'

const base = process.env.WAREHOUSE_URL ?? 'http://127.0.0.1:4200'
const client = createClient(base)

function show(label, result) {
  const status = result.status
  const summary = result.body?.error
    ? result.body.error.code + ': ' + result.body.error.message
    : JSON.stringify(result.body).slice(0, 160)
  console.log((status < 400 ? '✓' : '✗') + ' ' + label + ' → ' + status + ' ' + summary)
  return result
}

const health = await client.get('/health').catch(error => ({ status: 0, body: { error: error.message } }))
if (health.status !== 200) {
  console.error('无法连接仓单服务 ' + base + '，请先运行 npm start')
  process.exit(1)
}
show('health', health)

const split = await show('仓库回报拆袋 P6', await client.post('/reconcile/P6', {}, 'warehouse'))
if (split.body.status !== 'applied') {
  console.log('  拆分未落账：', split.body.issues ?? split.body)
  process.exit(0)
}

const draft = await show('市场起草转让', await client.post('/transfers', {
  seller: 'H1', buyer: 'H5', grams: 7400, targetGrade: 'A', fenPerKg: 8000,
  consignment: 'P6', bags: ['B01A', 'B01B'],
}, 'market'))
if (draft.status !== 201) process.exit(0)
const id = draft.body.transfer

await show('卖家同意明确克重与等级', await client.post('/transfers/' + id + '/consent', {
  accepted: true, grams: 7400, targetGrade: 'A',
}, 'seller'))
await show('仅一方同意时市场不能接受', await client.post('/transfers/' + id + '/accept', {}, 'market'))
await show('买家同意明确克重与等级', await client.post('/transfers/' + id + '/consent', {
  accepted: true, grams: 7400, targetGrade: 'A',
}, 'buyer'))
await show('市场接受并锁定整袋', await client.post('/transfers/' + id + '/accept', {}, 'market'))

const pickup = await show('买家发起提货', await client.post(
  '/transfers/' + id + '/pickups', {}, 'buyer'))
const pickupId = pickup.body.pickup
const load = await show('仓库短装（只装 B01A）', await client.post(
  '/pickups/' + pickupId + '/loads', {
    manifest: 'MAN-DEMO', carrier: 'C1', bags: ['B01A'],
  }, 'warehouse'))
const loadId = load.body.load
const delivery = await show('仓库确认交割（应显示缺袋）', await client.post(
  '/loads/' + loadId + '/accept', {}, 'warehouse'))
console.log('  实际交割克数：', delivery.body.transfer?.deliveredG,
  '缺少克数：', delivery.body.missingG)

const scan = await client.get('/scan/QR121')
console.log('扫码 QR121：', JSON.stringify({
  found: scan.body.found,
  canHandover: scan.body.canHandover,
  reason: scan.body.reason,
  review: scan.body.needsWarehouseConfirmation?.map(item => item.field),
}, null, 2))

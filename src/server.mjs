import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readBody, Auth } from './http.mjs'
import { DomainError, invalid } from './errors.mjs'
import { WarehouseService } from './service.mjs'

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function requireObject(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('请求体必须是 JSON 对象')
  }
  return body
}

function match(path, pattern) {
  const parts = path.split('/').filter(Boolean)
  const expected = pattern.split('/').filter(Boolean)
  if (parts.length !== expected.length) return null
  const params = {}
  for (let i = 0; i < expected.length; i += 1) {
    if (expected[i].startsWith(':')) {
      try {
        params[expected[i].slice(1)] = decodeURIComponent(parts[i])
      } catch {
        throw invalid('路径参数编码无效')
      }
    } else if (expected[i] !== parts[i]) return null
  }
  return params
}

/**
 * HTTP surface. Routes are grouped by the party allowed to call them; the
 * service re-checks the same invariants so the domain cannot be bypassed by a
 * direct import either.
 */
export function createApi({ service = new WarehouseService(), auth = Auth.fromEnv(), partner = null } = {}) {
  const routes = []
  const route = (method, pattern, roles, handler) => routes.push({ method, pattern, roles, handler })

  route('GET', '/health', [], async () => ({ status: 200, body: { ok: true, service: 'warehouse-receipt' } }))
  route('GET', '/bags', [], async ({ query }) => ({
    status: 200,
    body: { bags: service.listBags(Object.fromEntries(query)) },
  }))
  route('GET', '/bags/:bag', [], async ({ params }) => ({ status: 200, body: service.getBag(params.bag) }))
  route('POST', '/bags', ['warehouse'], async ({ body, actor }) => ({
    status: 201, body: service.bagView(service.addBag(requireObject(body))),
  }))
  route('GET', '/tests/:test', [], async ({ params }) => ({ status: 200, body: service.getTest(params.test) }))
  route('POST', '/tests/:test/withdraw', ['warehouse'], async ({ params, body, actor }) => ({
    status: 200, body: service.withdrawEvidence(params.test, requireObject(body), actor),
  }))
  route('POST', '/bags/:bag/split', ['warehouse'], async ({ params, body, actor }) => ({
    status: 201, body: service.splitBag(params.bag, requireObject(body), actor),
  }))
  route('POST', '/bags/:bag/retag', ['warehouse'], async ({ params, body, actor }) => ({
    status: 200, body: service.retagBag(params.bag, requireObject(body), actor),
  }))
  route('GET', '/bags/:bag/warehouse-record', [], async ({ params }) => ({
    status: 200, body: service.warehouseRecord(service.findBag(params.bag)),
  }))
  route('POST', '/bags/:bag/review', ['warehouse'], async ({ params, body, actor }) => ({
    status: 200, body: service.reviewBag(params.bag, requireObject(body), actor),
  }))

  route('POST', '/pledges', ['pledgee'], async ({ body, actor }) => ({
    status: 201, body: service.createPledge(requireObject(body), actor),
  }))
  route('GET', '/pledges/:pledge', [], async ({ params }) => ({ status: 200, body: service.getPledge(params.pledge) }))
  route('POST', '/pledges/:pledge/release', ['pledgee'], async ({ params, body, actor }) => ({
    status: 200, body: service.releasePledge(params.pledge, requireObject(body ?? {}), actor),
  }))

  route('GET', '/listings', [], async () => ({ status: 200, body: { listings: service.listListings() } }))
  route('POST', '/listings', ['market'], async ({ body, actor }) => ({
    status: 201, body: service.addListing(requireObject(body)),
  }))
  route('POST', '/transfers', ['market'], async ({ body, actor }) => ({
    status: 201, body: service.createTransfer(requireObject(body), actor),
  }))
  route('GET', '/transfers/:transfer', [], async ({ params }) => ({
    status: 200, body: service.getTransfer(params.transfer),
  }))
  route('POST', '/transfers/:transfer/consent', ['seller', 'buyer'], async ({ params, body, actor }) => ({
    status: 200, body: service.consentTransfer(params.transfer, actor, requireObject(body)),
  }))
  route('POST', '/transfers/:transfer/accept', ['market'], async ({ params, body, actor }) => ({
    status: 200, body: service.acceptTransfer(params.transfer, body ?? {}, actor),
  }))
  route('POST', '/transfers/:transfer/pickups', ['buyer'], async ({ params, body, actor }) => ({
    status: 201, body: service.createPickup({ ...(body ?? {}), transfer: params.transfer }, actor),
  }))
  route('POST', '/transfers/:transfer/replace', ['buyer'], async ({ params, body, actor }) => ({
    status: 200, body: service.replaceBags(params.transfer, requireObject(body), actor),
  }))
  route('POST', '/transfers/:transfer/cancel', ['buyer'], async ({ params, body, actor }) => ({
    status: 200, body: service.cancelRemainder(params.transfer, requireObject(body), actor),
  }))

  route('GET', '/pickups/:pickup', [], async ({ params }) => ({ status: 200, body: service.getPickup(params.pickup) }))
  route('POST', '/pickups/:pickup/loads', ['warehouse'], async ({ params, body, actor }) => ({
    status: 201, body: service.loadPickup(params.pickup, requireObject(body), actor),
  }))
  route('POST', '/loads/:load/accept', ['warehouse'], async ({ params, body, actor }) => ({
    status: 200, body: service.acceptDelivery(params.load, body ?? {}, actor),
  }))
  route('GET', '/loads/:load', [], async ({ params }) => ({ status: 200, body: service.getLoad(params.load) }))
  route('POST', '/settlements', ['market'], async ({ body, actor }) => ({
    status: 201, body: service.releaseSettlement(requireObject(body), actor),
  }))
  route('GET', '/settlements/:settlement', [], async ({ params }) => ({
    status: 200, body: service.getSettlement(params.settlement),
  }))

  route('GET', '/scan/:code', [], async ({ params }) => ({ status: 200, body: service.scan(params.code) }))
  route('GET', '/notices', [], async ({ query }) => ({
    status: 200, body: { notices: service.listNotices(Object.fromEntries(query)) },
  }))
  route('POST', '/notices/:notice/acknowledge', ['warehouse'], async ({ params, body, actor }) => ({
    status: 200, body: service.reviewNotice(params.notice, body ?? {}, actor),
  }))
  route('GET', '/events', [], async ({ query }) => ({
    status: 200,
    body: { events: service.listEvents(Number(query.get('since') ?? 0) || 0) },
  }))
  route('POST', '/reconcile/:consignment', ['warehouse'], async ({ params, body, actor }) => {
    const payload = requireObject(body ?? {})
    let record = payload.record
    if (record === undefined) {
      if (!partner) throw invalid('未配置仓库对接方，请在 record 中提供回报')
      record = await partner.fetchPacking(params.consignment)
    }
    return { status: 200, body: service.applyPackingRecord(params.consignment, record, actor) }
  })

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname
      const routeDef = routes.find(item => item.method === req.method && match(path, item.pattern))
      if (!routeDef) return send(res, 404, { error: { code: 'NOT_FOUND', message: '未知接口 ' + req.method + ' ' + path } })
      const params = match(path, routeDef.pattern)
      let actor = null
      if (routeDef.roles.length > 0) actor = auth.require(req, ...routeDef.roles)
      else if (req.headers.authorization) {
        try { actor = auth.authenticate(req) } catch { actor = null }
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : undefined
      const result = await routeDef.handler({ params, query: url.searchParams, body, actor, req })
      return send(res, result.status, result.body)
    } catch (error) {
      if (error instanceof DomainError) {
        return send(res, error.status, {
          error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) },
        })
      }
      // Malformed JSON bodies that are not DomainErrors should still be 422.
      if (error instanceof SyntaxError) {
        return send(res, 422, { error: { code: 'INVALID_REQUEST', message: '请求体不是合法 JSON' } })
      }
      console.error(error)
      return send(res, 500, { error: { code: 'INTERNAL', message: '服务内部错误' } })
    }
  })
}

/** Offline HTTP client for the local partner replay service. */
export function createPartnerClient(baseUrl = process.env.PARTNER_URL ?? 'http://127.0.0.1:4100', fetchImpl = fetch) {
  return {
    async fetchPacking(consignment) {
      const response = await fetchImpl(baseUrl + '/warehouse/packing/' + encodeURIComponent(consignment), {
        headers: { accept: 'application/json' },
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new DomainError('PARTNER_ERROR', '对接方返回 ' + response.status, 502, payload)
      }
      return payload
    },
    fingerprint(record) {
      return createHash('sha256').update(JSON.stringify(record)).digest('hex').slice(0, 16)
    },
  }
}

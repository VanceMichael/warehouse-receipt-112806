import { DomainError, invariant, invalid } from './errors.mjs'

const MAX_BODY = 256 * 1024
export const ROLES = ['warehouse', 'market', 'buyer', 'seller', 'pledgee', 'carrier', 'admin']

/**
 * A deliberately small bearer-token auth layer.
 *
 * The exercise is about the physical/ledger invariants rather than identity
 * infrastructure, but those invariants are meaningless if any caller can claim
 * to be the warehouse. Tokens carry a single role and a principal id; all
 * mutating routes require that the caller is one of the parties recorded on the
 * object they touch (owner, pledgee, market, carrier, ...).
 */
export class Auth {
  constructor(config = {}) {
    this.tokens = new Map()
    this.principals = new Map()
    const supplied = config.tokens ?? {}
    for (const [token, principal] of Object.entries(supplied)) {
      this.addToken(token, principal)
    }
  }

  static fromEnv(env = process.env) {
    const raw = env.WR_TOKENS_JSON
    if (!raw) {
      return new Auth({
        tokens: {
          'local-warehouse': { id: 'W1', role: 'warehouse' },
          'local-market': { id: 'M6', role: 'market' },
          'local-buyer': { id: 'H5', role: 'buyer' },
          'local-seller': { id: 'H1', role: 'seller' },
          'local-pledgee': { id: 'L2', role: 'pledgee' },
          'local-carrier': { id: 'C1', role: 'carrier' },
          'local-admin': { id: 'ADMIN', role: 'admin' },
        },
      })
    }
    return new Auth({ tokens: JSON.parse(raw) })
  }

  addToken(token, principal) {
    invariant(typeof token === 'string' && token.length >= 8, 'TOKEN_TOO_SHORT', 'token must be at least 8 characters', 500)
    invariant(principal && ROLES.includes(principal.role), 'INVALID_ROLE', 'unknown role: ' + principal.role, 500)
    invariant(typeof principal.id === 'string' && principal.id.length > 0, 'INVALID_PRINCIPAL', 'principal id required', 500)
    this.tokens.set(token, { id: principal.id, role: principal.role })
    this.principals.set(principal.id, { id: principal.id, role: principal.role })
  }

  authenticate(req) {
    const header = req.headers['authorization']
    invariant(typeof header === 'string' && header.startsWith('Bearer '), 'AUTH_REQUIRED', 'bearer token required', 401)
    const token = header.slice('Bearer '.length)
    const principal = this.tokens.get(token)
    if (!principal) {
      throw new DomainError('AUTH_INVALID', 'unknown or disabled token', 401)
    }
    return principal
  }

  require(req, ...roles) {
    const principal = this.authenticate(req)
    if (roles.length > 0 && !roles.includes(principal.role) && principal.role !== 'admin') {
      invariant(false, 'FORBIDDEN', '角色 ' + principal.role + ' 无权执行该操作', 403)
    }
    return principal
  }
}

export const LOCAL_TOKENS = {
  warehouse: 'local-warehouse',
  market: 'local-market',
  buyer: 'local-buyer',
  seller: 'local-seller',
  pledgee: 'local-pledgee',
  carrier: 'local-carrier',
  admin: 'local-admin',
}

/** Convenience client used by tests and the CLI walkthrough. */
export function createClient(baseUrl, tokens = LOCAL_TOKENS) {
  async function call(method, path, body, role) {
    const headers = { accept: 'application/json' }
    if (role) headers.authorization = 'Bearer ' + tokens[role]
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.json().catch(() => null)
    return { status: response.status, body: payload }
  }
  return {
    get: (path, role) => call('GET', path, undefined, role),
    post: (path, body, role) => call('POST', path, body ?? {}, role),
  }
}

export async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw invalid('request body exceeds ' + MAX_BODY + ' bytes')
    chunks.push(chunk)
  }
  if (size === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw invalid('request body must be valid JSON')
  }
}

import { DomainError, conflict, invalid, notFound } from './errors.mjs'

export function asText(value, field, { optional = false, max = 200 } = {}) {
  if (value === undefined || value === null) {
    if (optional) return undefined
    throw invalid(field + ' 必填')
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid(field + ' 必须是非空字符串')
  }
  if (value.length > max) throw invalid(field + ' 过长')
  return value.trim()
}

export function asId(value, field) {
  return asText(value, field, { max: 80 })
}

export function asGrams(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid(field + ' 必须是正整数克重')
  }
  return value
}

export function asNonNegativeGrams(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(field + ' 必须是非负整数克重')
  }
  return value
}

export function asArray(value, field, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return []
    throw invalid(field + ' 必须是数组')
  }
  if (!Array.isArray(value)) throw invalid(field + ' 必须是数组')
  return value
}

export function unique(values, field) {
  const seen = new Set(values)
  if (seen.size !== values.length) throw invalid(field + ' 不能重复')
  return values
}

export function asPrice(value, field = 'fenPerKg') {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid(field + ' 必须是正整数（分/公斤）')
  }
  return value
}

export function amountFor(weightGrams, priceFenPerKg) {
  return Math.floor((weightGrams * priceFenPerKg) / 1000)
}

/** Exact amount in milli-fen; callers floor only the final total to fen. */
export function amountMilliFen(weightGrams, priceFenPerKg) {
  return weightGrams * priceFenPerKg
}

export function requireRole(actor, ...roles) {
  if (!actor || typeof actor !== 'object') {
    throw new DomainError('AUTH_REQUIRED', '需要身份', 401)
  }
  if (actor.role !== 'admin' && !roles.includes(actor.role)) {
    throw new DomainError('FORBIDDEN', '角色 ' + actor.role + ' 无权执行该操作', 403)
  }
}

export function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

export function notFoundError(what, id) {
  return notFound(what + ' 不存在：' + id)
}

export function missing(what, id) {
  return conflict('NOT_ALLOCATED', what + ' 未分配给本单：' + id)
}

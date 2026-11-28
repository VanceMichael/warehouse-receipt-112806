export class DomainError extends Error {
  constructor(code, message, status = 409, details = undefined) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export function invariant(condition, code, message, status = 409, details = undefined) {
  if (!condition) throw new DomainError(code, message, status, details)
}

export function notFound(message) {
  return new DomainError('NOT_FOUND', message, 404)
}

export function invalid(message, details) {
  return new DomainError('INVALID_REQUEST', message, 422, details)
}

export function conflict(code, message, details) {
  return new DomainError(code, message, 409, details)
}

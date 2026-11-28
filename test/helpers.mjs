import { WarehouseService } from '../src/service.mjs'

export const W = { id: 'W1', role: 'warehouse' }
export const M = { id: 'M6', role: 'market' }
export const B = { id: 'H5', role: 'buyer' }
export const S = { id: 'H1', role: 'seller' }
export const P = { id: 'L2', role: 'pledgee' }
export const C = { id: 'C1', role: 'carrier' }

export function freshService(options = {}) {
  let tick = 0
  return new WarehouseService({
    seed: true,
    clock: () => Date.UTC(2026, 10, 28, 10, 0, tick++),
    ...options,
  })
}

/**
 * Draft -> both consents -> market acceptance.
 * Listing terms are used only when they match the selected bags; otherwise
 * pass explicit terms (grams, targetGrade, fenPerKg, consignment).
 */
export function agreeAndAccept(service, options = {}) {
  const {
    listing, bags, seller = S, buyer = B, market = M,
    grams, targetGrade = 'A', fenPerKg = 8000,
    consignment = 'P-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
  } = options
  const terms = listing !== undefined
    ? { listing, bags }
    : { seller: seller.id, buyer: buyer.id, grams, targetGrade, fenPerKg, consignment, bags }
  const draft = service.createTransfer(terms, market)
  service.consentTransfer(draft.transfer, seller, {
    accepted: true, grams: draft.grams, targetGrade: draft.targetGrade,
  })
  service.consentTransfer(draft.transfer, buyer, {
    accepted: true, grams: draft.grams, targetGrade: draft.targetGrade,
  })
  return service.acceptTransfer(draft.transfer, {}, market)
}

/** B01 7500g -> B01A 2500 + B01B 4900, registered loss 100. */
export function splitB01(service) {
  return service.splitBag('B01', {
    parts: [
      { bag: 'B01A', g: 2500, code: 'QR121' },
      { bag: 'B01B', g: 4900, code: 'QR122' },
    ],
    lossG: 100,
    lossReason: '破碎',
  }, W)
}

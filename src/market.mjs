import {
  asArray, asGrams, asId, asPrice, asText, amountFor, amountMilliFen, clone, missing,
  notFoundError, requireRole, unique,
} from './core.mjs'
import { DomainError, conflict, invalid } from './errors.mjs'

function requireConsent(value, field) {
  if (value !== true) throw invalid(field + ' 必须由相应一方确认为 true')
}

function byBagId(a, b) {
  return a.bag < b.bag ? -1 : a.bag > b.bag ? 1 : 0
}

export const marketMethods = {
  // --------------------------------------------------------------- listings

  addListing(input) {
    const listing = asId(input.listing, 'listing')
    if (this.listings.has(listing)) throw conflict('LISTING_EXISTS', '挂牌已存在：' + listing)
    const record = {
      listing,
      seller: asId(input.seller, 'seller'),
      buyer: asId(input.buyer, 'buyer'),
      consignment: asId(input.consignment, 'consignment'),
      grams: asGrams(input.grams, 'grams'),
      targetGrade: asText(input.targetGrade, 'targetGrade'),
      fenPerKg: asPrice(input.fenPerKg),
      createdAt: this.now(),
    }
    this.listings.set(listing, record)
    return clone(record)
  },

  getListing(listingId) {
    const listing = this.listings.get(listingId)
    if (!listing) throw notFoundError('挂牌', listingId)
    return clone(listing)
  },

  listListings() {
    return [...this.listings.values()].map(clone)
  },

  // -------------------------------------------------------------- transfers

  /**
   * A transfer starts as a market-drafted proposal. It becomes accepted only
   * after the actual seller and buyer each consent to the exact weight and
   * acceptance grade, and the market then reserves *whole* physical bags.
   * There is deliberately no way to allocate a receipt-line remainder that is
   * not backed by bags.
   */
  createTransfer(input, actor) {
    requireRole(actor, 'market')
    let listingRecord
    if (input.listing !== undefined) {
      listingRecord = this.listings.get(asId(input.listing, 'listing'))
      if (!listingRecord) throw notFoundError('挂牌', input.listing)
    }
    const seller = input.seller === undefined
      ? listingRecord?.seller
      : asId(input.seller, 'seller')
    const buyer = input.buyer === undefined
      ? listingRecord?.buyer
      : asId(input.buyer, 'buyer')
    const grams = input.grams === undefined
      ? listingRecord?.grams
      : asGrams(input.grams, 'grams')
    const targetGrade = input.targetGrade === undefined
      ? listingRecord?.targetGrade
      : asText(input.targetGrade, 'targetGrade')
    const fenPerKg = input.fenPerKg === undefined
      ? listingRecord?.fenPerKg
      : asPrice(input.fenPerKg)
    if (!seller || !buyer || !grams || !targetGrade || !fenPerKg) {
      throw invalid('需要卖家、买家、克重、验收等级和单价')
    }
    if (listingRecord) {
      if (listingRecord.seller !== seller || listingRecord.buyer !== buyer ||
          listingRecord.grams !== grams || listingRecord.targetGrade !== targetGrade ||
          listingRecord.fenPerKg !== fenPerKg) {
        throw conflict('LISTING_TERMS_MISMATCH', '转让条款与挂牌 M' + listingRecord.listing + ' 不一致')
      }
    }

    const bagIds = unique(asArray(input.bags, 'bags').map(item => asId(item, 'bags[]')), 'bags')
    if (bagIds.length === 0) throw invalid('bags 不能为空：转让必须落实到整袋')
    // Draft validation: the bags must exist, be free, and belong to the seller
    // at the proposed grade. Availability is re-checked atomically on
    // acceptance in case anything changed while consents were collected.
    for (const id of bagIds) {
      const bag = this.findBag(id)
      this.assertStockUnit(bag, '转让草拟')
      this.assertNoPledge(bag, '转让草拟')
      if (bag.owner !== seller) throw conflict('NOT_OWNER', '袋 ' + bag.id + ' 不属于卖家 ' + seller)
      if (bag.grade !== targetGrade) {
        throw conflict('GRADE_MISMATCH', '袋 ' + bag.id + ' 等级 ' + bag.grade + '，与验收等级 ' + targetGrade + ' 不符')
      }
      if (bag.transferId) throw conflict('BAG_ALLOCATED', '袋已分配给其他转让：' + bag.id)
      if (bag.pickupId) throw conflict('BAG_ALLOCATED', '袋已在提货流程中：' + bag.id)
    }

    const transferId = this.nextId('TR', this.transfers)
    const consignment = input.consignment === undefined
      ? listingRecord?.consignment ?? this.nextId('P')
      : asId(input.consignment, 'consignment')
    if (this.findTransferByConsignment(consignment) || this.findPickupByConsignment(consignment)) {
      throw conflict('CONSIGNMENT_TAKEN', '委托编号已在使用：' + consignment)
    }
    const at = this.now()
    const transfer = {
      id: transferId,
      listing: listingRecord?.listing ?? null,
      seller,
      buyer,
      grams,
      targetGrade,
      fenPerKg,
      consignment,
      bags: bagIds,
      status: 'draft',
      createdAt: at,
      acceptedAt: null,
      acceptedBy: null,
      consents: {
        seller: null,
        buyer: null,
      },
      settledFen: 0,
      settlements: [],
      history: [{ event: 'drafted', at, actor: { id: actor.id, role: actor.role }, bags: bagIds }],
    }
    this.transfers.set(transferId, transfer)
    this.consignments.set(consignment, {
      ...(this.consignments.get(consignment) ?? {}),
      transfer: transferId,
    })
    this.record('transfer.drafted', actor, {
      transfer: transferId, buyer, seller, grams, targetGrade, fenPerKg,
      consignment, bags: bagIds,
    })
    return this.transferView(transfer)
  },

  /**
   * Buyer or seller consent must come from the named principal and must state
   * the same exact weight and grade. Once both are present the market may
   * accept; consent alone does not reserve or move any bag.
   */
  consentTransfer(transferId, actor, input = {}) {
    const transfer = this.findTransfer(transferId)
    if (transfer.status !== 'draft') {
      throw conflict('TRANSFER_NOT_DRAFT', '转让当前状态为 ' + transfer.status + '，不再接受同意')
    }
    if (actor.role !== 'seller' && actor.role !== 'buyer' && actor.role !== 'admin') {
      throw conflict('FORBIDDEN', '只有买卖双方可以表示同意')
    }
    const side = actor.role === 'admin'
      ? asText(input.side, 'side')
      : actor.role
    if (side !== 'seller' && side !== 'buyer') throw invalid('side 必须是 seller 或 buyer')
    if (actor.role !== 'admin' && transfer[side] !== actor.id) {
      throw conflict('FORBIDDEN', '只有 ' + side + ' ' + transfer[side] + ' 本人可以表示同意')
    }
    if (input.accepted !== true) throw invalid('accepted 必须为 true 表示明确同意')
    if (asGrams(input.grams, 'grams') !== transfer.grams) {
      throw conflict('CONSENT_TERMS_MISMATCH', '同意的克重与转让约定不一致')
    }
    if (asText(input.targetGrade, 'targetGrade') !== transfer.targetGrade) {
      throw conflict('CONSENT_TERMS_MISMATCH', '同意的验收等级与转让约定不一致')
    }
    const at = this.now()
    transfer.consents[side] = { by: transfer[side], at, grams: transfer.grams, targetGrade: transfer.targetGrade }
    transfer.history.push({ event: side + '_consented', at, actor: { id: actor.id, role: actor.role } })
    this.record('transfer.consented', actor, {
      transfer: transfer.id, side, grams: transfer.grams, targetGrade: transfer.targetGrade,
    })
    return this.transferView(transfer)
  },

  /**
   * Market acceptance is the atomic step that binds bag identity to the deal:
   * both consents are present, every bag is free, and the whole-bag weight
   * equals the agreed weight exactly.
   */
  acceptTransfer(transferId, input, actor) {
    requireRole(actor, 'market')
    const transfer = this.findTransfer(transferId)
    if (transfer.status !== 'draft') {
      throw conflict('TRANSFER_NOT_DRAFT', '转让当前状态为 ' + transfer.status + '，不能重复接受')
    }
    if (!transfer.consents.seller || !transfer.consents.buyer) {
      throw conflict('CONSENTS_MISSING', '买卖双方尚未就明确克重和验收等级表示同意')
    }
    const bags = transfer.bags.map(id => this.findBag(id))
    let total = 0
    for (const bag of bags) {
      this.assertStockUnit(bag, '转让')
      this.assertNoPledge(bag, '转让')
      if (bag.owner !== transfer.seller) throw conflict('NOT_OWNER', '袋 ' + bag.id + ' 不属于卖家 ' + transfer.seller)
      if (bag.grade !== transfer.targetGrade) {
        throw conflict('GRADE_MISMATCH', '袋 ' + bag.id + ' 等级已变化，与验收等级 ' + transfer.targetGrade + ' 不符')
      }
      if (bag.transferId) throw conflict('BAG_ALLOCATED', '袋已分配给其他转让：' + bag.id)
      if (bag.pickupId) throw conflict('BAG_ALLOCATED', '袋已在提货流程中：' + bag.id)
      total += bag.declaredG
    }
    if (total !== transfer.grams) {
      throw conflict('WEIGHT_NOT_WHOLE_BAGS',
        '整袋合计 ' + total + 'g 与约定 ' + transfer.grams + 'g 不一致；不允许以袋外账面余量凑足',
        { agreedG: transfer.grams, bagsG: total, differenceG: transfer.grams - total })
    }
    const at = this.now()
    for (const bag of bags) {
      bag.transferId = transfer.id
      bag.version += 1
    }
    transfer.status = 'accepted'
    transfer.acceptedAt = at
    transfer.acceptedBy = { id: actor.id, role: actor.role }
    transfer.history.push({ event: 'accepted', at, actor: { id: actor.id, role: actor.role }, bags: transfer.bags })
    this.record('transfer.accepted', actor, {
      transfer: transfer.id, buyer: transfer.buyer, seller: transfer.seller,
      grams: transfer.grams, targetGrade: transfer.targetGrade, fenPerKg: transfer.fenPerKg,
      consignment: transfer.consignment, bags: transfer.bags,
    })
    return this.transferView(transfer)
  },

  transferView(transfer) {
    const bagViews = transfer.bags.map(id => {
      const bag = this.bags.get(id)
      return bag ? this.bagView(bag) : { bag: id, missing: true }
    })
    const deliveredG = transfer.bags.reduce((sum, id) => {
      const bag = this.bags.get(id)
      return sum + (bag && bag.status === 'delivered' ? bag.declaredG : 0)
    }, 0)
    const unfulfilled = transfer.bags.filter(id => {
      const bag = this.bags.get(id)
      return bag && bag.status !== 'delivered' && bag.status !== 'cancelled' && !bag.replacedBy
    })
    return {
      transfer: transfer.id,
      listing: transfer.listing,
      consignment: transfer.consignment,
      seller: transfer.seller,
      buyer: transfer.buyer,
      grams: transfer.grams,
      targetGrade: transfer.targetGrade,
      fenPerKg: transfer.fenPerKg,
      amountFen: amountFor(transfer.grams, transfer.fenPerKg),
      status: transfer.status,
      bags: bagViews,
      deliveredG,
      unfulfilledBags: unfulfilled,
      settledFen: transfer.settledFen,
      settlements: clone(transfer.settlements),
      consents: clone(transfer.consents),
      createdAt: transfer.createdAt,
    }
  },

  getTransfer(transferId) {
    return this.transferView(this.findTransfer(transferId))
  },

  findTransferByConsignment(consignment) {
    const ref = this.consignments.get(consignment)
    return ref?.transfer ? this.transfers.get(ref.transfer) : undefined
  },

  // ---------------------------------------------------------------- pickups

  createPickup(input, actor) {
    requireRole(actor, 'buyer')
    const transfer = this.findTransfer(asId(input.transfer, 'transfer'))
    if (actor.role !== 'admin' && transfer.buyer !== actor.id) {
      throw conflict('FORBIDDEN', '只有买家 ' + transfer.buyer + ' 可以发起提货')
    }
    if (transfer.status === 'cancelled') throw conflict('TRANSFER_CANCELLED', '转让已取消')
    if (transfer.status !== 'accepted' && transfer.status !== 'partial') {
      throw conflict('TRANSFER_NOT_ACCEPTED', '转让尚未被市场接受，不能提货：' + transfer.status)
    }
    const requested = input.bags === undefined
      ? transfer.bags.filter(id => {
        const bag = this.bags.get(id)
        return bag && bag.status === 'in_stock' && !bag.pickupId &&
          !bag.blocked && !bag.hold && !this.activePledge(bag)
      })
      : unique(asArray(input.bags, 'bags').map(item => asId(item, 'bags[]')), 'bags')
    if (requested.length === 0) throw invalid('没有可提货的袋')
    const lines = []
    for (const id of requested) {
      if (!transfer.bags.includes(id)) throw missing('袋', id)
      const bag = this.findBag(id)
      this.assertStockUnit(bag, '提货')
      this.assertNoPledge(bag, '提货')
      if (bag.transferId !== transfer.id) throw conflict('BAG_ALLOCATED', '袋不属于该转让：' + bag.id)
      if (bag.pickupId) throw conflict('BAG_ALREADY_PICKUP', '袋已提交提货：' + bag.id)
      lines.push({ bag: bag.id, g: bag.declaredG, code: bag.code, state: 'pending', load: null })
    }
    const pickupId = this.nextId('PK', this.pickups)
    const pickup = {
      id: pickupId,
      transfer: transfer.id,
      consignment: transfer.consignment,
      buyer: transfer.buyer,
      seller: transfer.seller,
      lines: lines.sort(byBagId),
      status: 'open',
      createdAt: this.now(),
      history: [{ event: 'requested', at: this.now(), actor: { id: actor.id, role: actor.role }, bags: lines.map(line => line.bag) }],
    }
    for (const line of lines) {
      this.findBag(line.bag).pickupId = pickupId
    }
    this.pickups.set(pickupId, pickup)
    this.consignments.set(pickup.consignment, {
      ...(this.consignments.get(pickup.consignment) ?? {}),
      pickup: pickupId,
    })
    this.record('pickup.requested', actor, {
      pickup: pickupId, transfer: transfer.id, bags: lines.map(line => line.bag),
      grams: lines.reduce((sum, line) => sum + line.g, 0),
    })
    return this.pickupView(pickup)
  },

  pickupView(pickup) {
    const live = pickup.lines.filter(line => line.state !== 'cancelled')
    const pendingG = live.filter(line => line.state === 'pending' || line.state === 'blocked')
      .reduce((sum, line) => sum + line.g, 0)
    const loadedG = live.filter(line => line.state === 'loaded' || line.state === 'delivered')
      .reduce((sum, line) => sum + line.g, 0)
    return {
      pickup: pickup.id,
      transfer: pickup.transfer,
      consignment: pickup.consignment,
      buyer: pickup.buyer,
      seller: pickup.seller,
      status: pickup.status,
      lines: clone(pickup.lines),
      grams: live.reduce((sum, line) => sum + line.g, 0),
      loadedG,
      pendingG,
      createdAt: pickup.createdAt,
      history: clone(pickup.history),
    }
  },

  getPickup(pickupId) {
    return this.pickupView(this.findPickup(pickupId))
  },

  findPickupByConsignment(consignment) {
    const ref = this.consignments.get(consignment)
    return ref?.pickup ? this.pickups.get(ref.pickup) : undefined
  },

  // ------------------------------------------------------------------ loads

  /** Warehouse reports what actually went on the truck. A short manifest is
   *  legal; the missing bags stay pending and the delivery is not complete. */
  loadPickup(pickupId, input, actor) {
    requireRole(actor, 'warehouse')
    const pickup = this.findPickup(pickupId)
    if (pickup.status === 'delivered' || pickup.status === 'cancelled') {
      throw conflict('PICKUP_CLOSED', '提货单已结束：' + pickup.id)
    }
    const bagIds = unique(asArray(input.bags, 'bags').map(item => asId(item, 'bags[]')), 'bags')
    if (bagIds.length === 0) throw invalid('bags 不能为空：装车清单至少一袋')
    const carrier = asId(input.carrier, 'carrier')
    const manifest = asId(input.manifest, 'manifest')
    if (this.loadsByManifest?.has(manifest)) {
      throw conflict('MANIFEST_EXISTS', '装车清单编号已存在：' + manifest)
    }
    const at = this.now()
    const lines = []
    for (const bagId of bagIds) {
      const line = pickup.lines.find(item => item.bag === bagId)
      if (!line) throw missing('提货袋', bagId)
      if (line.state === 'loaded' || line.state === 'delivered') {
        throw conflict('BAG_ALREADY_LOADED', '袋已装车：' + bagId)
      }
      if (line.state === 'cancelled') throw conflict('BAG_CANCELLED', '袋已取消：' + bagId)
      const bag = this.findBag(bagId)
      if (line.state === 'blocked' || bag.status === 'blocked' || bag.blocked) {
        throw conflict('BAG_BLOCKED', '袋被检验证据停用，不能装车：' + bagId)
      }
      this.assertStockUnit(bag, '装车')
      this.assertNoPledge(bag, '装车')
      lines.push({ bag: bag.id, g: bag.declaredG, code: bag.code })
    }
    const loadId = this.nextId('LOAD', this.loads)
    const load = {
      id: loadId,
      pickup: pickup.id,
      transfer: pickup.transfer,
      consignment: pickup.consignment,
      manifest,
      carrier,
      lines,
      grams: lines.reduce((sum, line) => sum + line.g, 0),
      partial: false,
      status: 'loaded',
      loadedAt: at,
      deliveredAt: null,
      acceptedBy: null,
      settlement: null,
    }
    this.loads.set(loadId, load)
    this.loadsByManifest ??= new Map()
    this.loadsByManifest.set(manifest, loadId)
    for (const line of lines) {
      const pickupLine = pickup.lines.find(item => item.bag === line.bag)
      pickupLine.state = 'loaded'
      pickupLine.load = loadId
      const bag = this.findBag(line.bag)
      bag.status = 'loaded'
      bag.location = 'carrier:' + carrier
      bag.loadId = loadId
      bag.receiver = carrier
      bag.version += 1
      bag.codeHistory.push({
        code: bag.code, at, reason: 'loaded', manifest,
        carrier, actor: { id: actor.id, role: actor.role },
      })
    }
    const open = pickup.lines.filter(line => line.state !== 'cancelled' && line.state !== 'delivered')
    load.partial = open.some(line => line.state !== 'loaded')
    pickup.status = open.length === 0 ? 'delivered' : load.partial ? 'partial' : 'loaded'
    pickup.history.push({
      event: 'loaded', at, actor: { id: actor.id, role: actor.role },
      load: loadId, manifest, carrier, bags: bagIds, partial: load.partial,
    })
    this.record('pickup.loaded', actor, {
      load: loadId, pickup: pickup.id, manifest, carrier, bags: bagIds,
      g: load.grams, partial: load.partial,
    })
    return this.loadView(load)
  },

  loadView(load) {
    return {
      load: load.id,
      pickup: load.pickup,
      transfer: load.transfer,
      consignment: load.consignment,
      manifest: load.manifest,
      carrier: load.carrier,
      bags: clone(load.lines),
      grams: load.grams,
      partial: load.partial,
      status: load.status,
      loadedAt: load.loadedAt,
      deliveredAt: load.deliveredAt,
      acceptedBy: clone(load.acceptedBy),
      settlement: clone(load.settlement),
    }
  },

  getLoad(loadId) {
    return this.loadView(this.findLoad(loadId))
  },

  findLoad(loadId) {
    const load = this.loads.get(loadId)
    if (!load) throw notFoundError('装车单', loadId)
    return load
  },

  /** Warehouse accepts that the physical hand-over happened. */
  acceptDelivery(loadId, input, actor) {
    requireRole(actor, 'warehouse')
    const load = this.findLoad(loadId)
    if (load.status === 'delivered') throw conflict('ALREADY_DELIVERED', '装车单已确认交割')
    if (load.status !== 'loaded') throw conflict('NOT_LOADED', '装车单尚未装车')
    if (input && input.manifest !== undefined && asId(input.manifest, 'manifest') !== load.manifest) {
      throw conflict('MANIFEST_MISMATCH', '回传的装车清单与提单不符')
    }
    const at = this.now()
    load.status = 'delivered'
    load.deliveredAt = at
    load.acceptedBy = { id: actor.id, role: actor.role }
    const pickup = this.findPickup(load.pickup)
    const transfer = this.findTransfer(load.transfer)
    for (const line of load.lines) {
      const pickupLine = pickup.lines.find(item => item.bag === line.bag)
      pickupLine.state = 'delivered'
      const bag = this.findBag(line.bag)
      bag.status = 'delivered'
      bag.location = 'receiver:' + bag.receiver
      bag.owner = transfer.buyer
      bag.version += 1
      bag.codeHistory.push({
        code: bag.code, at, reason: 'delivered',
        manifest: load.manifest, carrier: bag.receiver,
        actor: { id: actor.id, role: actor.role },
      })
    }
    const open = pickup.lines.filter(line => line.state !== 'cancelled')
    const allDelivered = open.every(line => line.state === 'delivered')
    pickup.status = allDelivered ? 'delivered' : 'partial'
    pickup.history.push({
      event: 'delivery_accepted', at, actor: { id: actor.id, role: actor.role },
      load: load.id, manifest: load.manifest, bags: load.lines.map(line => line.bag),
    })
    const deliveredG = transfer.bags.reduce((sum, id) => {
      const bag = this.bags.get(id)
      return sum + (bag && bag.status === 'delivered' ? bag.declaredG : 0)
    }, 0)
    if (deliveredG === transfer.grams) transfer.status = 'fulfilled'
    else if (deliveredG > 0) transfer.status = 'partial'
    this.record('delivery.accepted', actor, {
      load: load.id, pickup: pickup.id, manifest: load.manifest,
      bags: load.lines.map(line => line.bag), partial: !allDelivered,
    })
    return {
      load: this.loadView(load),
      pickup: this.pickupView(pickup),
      transfer: this.transferView(transfer),
      complete: allDelivered,
      missingG: deliveredG < transfer.grams ? transfer.grams - deliveredG : 0,
    }
  },

  // ------------------------------------------------------------ settlements

  /** Market releases money only after warehouse-accepted physical delivery,
   *  and only for the bags actually on the accepted manifest. */
  releaseSettlement(input, actor) {
    requireRole(actor, 'market')
    const load = input.load !== undefined
      ? this.findLoad(asId(input.load, 'load'))
      : this.findLoadByManifest(asId(input.manifest, 'manifest'))
    if (load.status !== 'delivered') {
      throw conflict('DELIVERY_NOT_ACCEPTED', '仓库尚未确认实物交割，不能释放金额')
    }
    if (load.settlement) throw conflict('ALREADY_SETTLED', '该装车单已结算：' + load.settlement)
    const transfer = this.findTransfer(load.transfer)
    // A post-hand-over re-inspection may have flagged bags on this manifest.
    // Those must be resolved with the warehouse before their money is released.
    const held = load.lines
      .map(line => this.findBag(line.bag))
      .filter(bag => bag.hold || bag.blocked || bag.status === 'quarantine')
    if (held.length > 0) {
      throw conflict('DELIVERY_UNDER_REVIEW',
        '装车袋 ' + held.map(bag => bag.id).join(',') + ' 受复检影响，需仓库与收货方核对后才能释放对应金额',
        { bags: held.map(bag => bag.id) })
    }
    const perBag = load.lines.map(line => {
      const exact = amountMilliFen(line.g, transfer.fenPerKg)
      return {
        bag: line.bag,
        g: line.g,
        amountMilliFen: exact,
        amountFen: Math.floor(exact / 1000),
      }
    })
    // Every bag is paid by its actual grams; only the aggregate is floored to
    // whole fen, so historical per-bag figures never drift when re-summed.
    const amountFen = Math.floor(perBag.reduce((sum, item) => sum + item.amountMilliFen, 0) / 1000)
    const settlement = {
      id: this.nextId('SET', this.settlements),
      transfer: transfer.id,
      load: load.id,
      manifest: load.manifest,
      perBag,
      amountFen,
      releasedAt: this.now(),
      releasedBy: { id: actor.id, role: actor.role },
    }
    this.settlements.set(settlement.id, settlement)
    load.settlement = settlement.id
    for (const line of load.lines) {
      const bag = this.findBag(line.bag)
      bag.settlementId = settlement.id
      bag.version += 1
    }
    transfer.settledFen += amountFen
    transfer.settlements.push(settlement.id)
    this.record('settlement.released', actor, {
      settlement: settlement.id, transfer: transfer.id, load: load.id,
      amountFen, perBag,
    })
    return settlement
  },

  findLoadByManifest(manifest) {
    const id = this.loadsByManifest?.get(manifest)
    if (!id) throw notFoundError('装车单', manifest)
    return this.findLoad(id)
  },

  getSettlement(settlementId) {
    const settlement = this.settlements.get(settlementId)
    if (!settlement) throw notFoundError('结算单', settlementId)
    return clone(settlement)
  },

  // ------------------------------------------------- replacements / cancellations

  /** Unfulfilled goods may be swapped only with explicit buyer confirmation,
   *  and the swapped-out/in bags must match weight exactly. */
  replaceBags(transferId, input, actor) {
    const transfer = this.findTransfer(transferId)
    if (transfer.status !== 'accepted' && transfer.status !== 'partial') {
      throw conflict('TRANSFER_NOT_ACCEPTED', '转让当前状态为 ' + transfer.status + '，不能换袋')
    }
    // Buyer confirmation must come from the buyer's own credential; the market
    // records the outcome but cannot assert consent on the buyer's behalf.
    if (actor.role !== 'buyer' && actor.role !== 'admin') {
      throw conflict('FORBIDDEN', '只有买家可以确认换袋')
    }
    if (actor.role === 'buyer' && transfer.buyer !== actor.id) {
      throw conflict('FORBIDDEN', '只有买家 ' + transfer.buyer + ' 可以确认换袋')
    }
    requireConsent(input.buyerAccepted, 'buyerAccepted')
    const remove = unique(asArray(input.removeBags, 'removeBags').map(item => asId(item, 'removeBags[]')), 'removeBags')
    const add = unique(asArray(input.addBags, 'addBags').map(item => asId(item, 'addBags[]')), 'addBags')
    if (remove.length === 0 || add.length === 0) throw invalid('换袋必须同时移除和加入袋')
    let removeG = 0
    for (const id of remove) {
      if (!transfer.bags.includes(id)) throw missing('转让袋', id)
      const bag = this.findBag(id)
      if (bag.status === 'loaded' || bag.status === 'delivered') {
        throw conflict('BAG_ALREADY_LOADED', '已装车或已交割的袋不能换掉：' + id)
      }
      if (bag.status === 'quarantine') {
        throw conflict('BAG_QUARANTINED', '仓库隔离中的袋不能换掉：' + id)
      }
      // A bag stopped by re-inspection *may* be removed from a deal once the
      // buyer confirms a replacement; what it cannot do is leave the warehouse
      // as-is. Keeping it in place is also allowed.
      if (bag.pickupId) {
        const pickup = this.pickups.get(bag.pickupId)
        const line = pickup?.lines.find(item => item.bag === id)
        if (line && (line.state === 'loaded' || line.state === 'delivered')) {
          throw conflict('BAG_ALREADY_LOADED', '已装车的袋不能换掉：' + id)
        }
      }
      removeG += bag.declaredG
    }
    let addG = 0
    const prepared = []
    for (const id of add) {
      if (this.bags.has(id)) {
        const bag = this.bags.get(id)
        this.assertStockUnit(bag, '换入')
        this.assertNoPledge(bag, '换入')
        if (bag.owner !== transfer.seller) throw conflict('NOT_OWNER', '替换袋不属于卖家：' + id)
        if (bag.grade !== transfer.targetGrade) throw conflict('GRADE_MISMATCH', '替换袋等级不符：' + id)
        if (bag.transferId || bag.pickupId) throw conflict('BAG_ALLOCATED', '替换袋已被占用：' + id)
        addG += bag.declaredG
        prepared.push(bag)
      } else {
        throw notFoundError('替换袋', id)
      }
    }
    if (removeG !== addG) {
      throw conflict('REPLACEMENT_WEIGHT_MISMATCH',
        '换出 ' + removeG + 'g 与换入 ' + addG + 'g 不一致；未登记差额不能挂牌',
        { removeG, addG })
    }
    const pickupId = remove
      .map(id => this.bags.get(id)?.pickupId)
      .find(Boolean)
    const pickup = pickupId ? this.pickups.get(pickupId) : undefined
    const at = this.now()
    for (const id of remove) {
      const bag = this.findBag(id)
      bag.transferId = null
      bag.pickupId = null
      bag.version += 1
      if (pickup) {
        const line = pickup.lines.find(item => item.bag === id)
        if (line) line.state = 'cancelled'
      }
      transfer.bags = transfer.bags.filter(item => item !== id)
    }
    for (const bag of prepared) {
      bag.transferId = transfer.id
      bag.pickupId = pickup ? pickup.id : null
      bag.version += 1
      transfer.bags.push(bag.id)
      if (pickup) {
        pickup.lines.push({
          bag: bag.id, g: bag.declaredG, code: bag.code,
          state: 'pending', load: null,
        })
        pickup.lines.sort(byBagId)
        pickup.status = 'partial'
      }
    }
    transfer.history.push({
      event: 'replacement', at, actor: { id: actor.id, role: actor.role },
      remove, add: prepared.map(bag => bag.id), removeG, addG,
    })
    this.record('transfer.replaced', actor, {
      transfer: transfer.id, remove, add: prepared.map(bag => bag.id),
      removeG, addG, buyer: transfer.buyer,
    })
    return {
      transfer: this.transferView(transfer),
      pickup: pickup ? this.pickupView(pickup) : null,
    }
  },

  /** The undelivered part may be cancelled only with buyer confirmation. */
  cancelRemainder(transferId, input, actor) {
    const transfer = this.findTransfer(transferId)
    if (transfer.status === 'draft') {
      throw conflict('TRANSFER_NOT_ACCEPTED', '尚未接受的转让不能取消未交付部分')
    }
    if (actor.role !== 'buyer' && actor.role !== 'admin') {
      throw conflict('FORBIDDEN', '只有买家可以取消未交付部分')
    }
    if (actor.role === 'buyer' && transfer.buyer !== actor.id) {
      throw conflict('FORBIDDEN', '只有买家 ' + transfer.buyer + ' 可以确认取消')
    }
    requireConsent(input.buyerConfirmed, 'buyerConfirmed')
    // The undelivered part may be settled separately; only bags that are not
    // delivered and not already paid can be cancelled.
    const candidates = transfer.bags.filter(id => {
      const bag = this.bags.get(id)
      return bag && bag.status !== 'delivered' && !bag.settlementId
    })
    const requested = input.bags === undefined
      ? candidates
      : unique(asArray(input.bags, 'bags').map(item => asId(item, 'bags[]')), 'bags')
    if (requested.length === 0) throw invalid('没有可取消的未交付袋')
    const at = this.now()
    const cancelled = []
    for (const id of requested) {
      const bag = this.findBag(id)
      if (!transfer.bags.includes(id)) throw missing('转让袋', id)
      if (bag.status === 'loaded' || bag.status === 'delivered' || bag.settlementId) {
        throw conflict('BAG_DELIVERED', '已装车或已交割的袋不能取消：' + id)
      }
      if (bag.status === 'quarantine') {
        throw conflict('BAG_QUARANTINED', '仓库隔离中的袋不能取消，应先由仓库复核：' + id)
      }
      // Stopped-by-inspection bags are exactly the undelivered part the buyer
      // is allowed to cancel; they stay blocked for any future sale.
      if (bag.pickupId) {
        const pickup = this.pickups.get(bag.pickupId)
        const line = pickup?.lines.find(item => item.bag === id)
        if (line && (line.state === 'loaded' || line.state === 'delivered')) {
          throw conflict('BAG_DELIVERED', '已装车的袋不能取消：' + id)
        }
        if (line) line.state = 'cancelled'
        bag.pickupId = null
      }
      bag.transferId = null
      bag.version += 1
      transfer.bags = transfer.bags.filter(item => item !== id)
      cancelled.push(id)
    }
    const deliveredG = transfer.bags.reduce((sum, id) => {
      const bag = this.bags.get(id)
      return sum + (bag && bag.status === 'delivered' ? bag.declaredG : 0)
    }, 0)
    if (transfer.bags.length > 0) {
      transfer.status = deliveredG === transfer.grams ? 'fulfilled' : 'partial'
    } else {
      transfer.status = deliveredG === 0 ? 'cancelled' : 'cancelled_shortfall'
    }
    transfer.history.push({
      event: 'cancel_remainder', at, actor: { id: actor.id, role: actor.role },
      bags: cancelled,
    })
    this.record('transfer.cancelled', actor, {
      transfer: transfer.id, bags: cancelled, buyer: transfer.buyer,
      remainingDeliveredG: deliveredG,
    })
    return { transfer: this.transferView(transfer), cancelled }
  },

  // ------------------------------------------------------------------- scan

  /**
   * The physical buyer scans a code. The answer must identify the actual bag,
   * its origin and evidence, whether hand-over is currently possible, and which
   * points need warehouse confirmation. A superseded code never becomes a
   * second pickup credential: it only points at successors or a review.
   */
  scan(code) {
    const bagId = this.codeIndex.get(code)
    if (!bagId) {
      const review = [{ field: 'code', reason: '仓库没有该袋码的记录，请向仓库确认袋号与批次' }]
      return {
        code,
        found: false,
        credential: 'none',
        canHandover: false,
        reason: '未知袋码',
        successors: [],
        needsWarehouseConfirmation: review,
        review,
        notices: [],
      }
    }
    const bag = this.bags.get(bagId)
    const current = bag.code === code
    // Follow a superseded code down to the physical bags that are still valid
    // for hand-over, even across several split generations.
    const liveDescendants = this.descendants(bag.id).filter(item => item.status !== 'void')
    const successors = liveDescendants.map(child => ({
      bag: child.id,
      code: child.code,
      g: child.declaredG,
      status: child.status,
      current: child.code === code,
    }))
    const test = this.tests.get(bag.test)
    const review = []
    let credential = 'active'
    let canHandover = false
    let reason

    if (bag.status === 'void') {
      credential = 'superseded'
      reason = '原袋已由仓库拆分，原码不能提货'
      review.push({ field: 'split', reason: '实际袋重、损耗和子袋去向需向仓库确认', split: bag.splitId })
    } else if (!current) {
      credential = 'superseded'
      reason = '该码已被仓库重贴，需使用当前袋码'
      review.push({ field: 'code', reason: '重贴码记录需向仓库确认', currentCode: bag.code })
    } else if (bag.status === 'in_stock' && !bag.blocked && !bag.hold && !this.activePledge(bag)) {
      canHandover = true
      reason = '可办理交接'
    } else if (bag.status === 'loaded') {
      reason = '已交给承运人 ' + (bag.receiver ?? '')
      review.push({
        field: 'carrier',
        reason: '装车后的去向和收货方需向仓库确认',
        receiver: bag.receiver, load: bag.loadId,
      })
    } else if (bag.status === 'delivered') {
      reason = '已交割'
    } else if (bag.status === 'cancelled') {
      reason = '已取消'
    } else if (bag.status === 'quarantine') {
      reason = '袋在仓库隔离中，暂不能交接'
      review.push({ field: 'quarantine', reason: '隔离原因和解除条件需向仓库确认' })
    } else if (this.activePledge(bag)) {
      reason = '袋仍在质押中'
      review.push({ field: 'pledge', reason: '解押状态需向质权方和仓库确认', pledge: this.activePledge(bag).id })
    } else if (bag.status === 'blocked' || bag.blocked) {
      reason = '库内复检否定了该袋等级，暂不能交接'
      review.push({
        field: 'inspection',
        reason: '复检范围、revision 和能否恢复需向仓库确认',
        test: bag.test, revision: bag.blocked?.revision ?? test?.revision,
      })
    }

    if (bag.hold) {
      canHandover = false
      reason = reason ?? '装车后复检有影响，需仓库与收货方核对'
      review.push({
        field: 'loaded_inspection',
        reason: '该袋已交给承运人，需仓库联系实际收货方复核',
        test: bag.test, revision: bag.hold.revision, receiver: bag.receiver,
      })
    }
    if (bag.blocked) {
      canHandover = false
      review.push({
        field: 'inspection',
        reason: '该袋及同一证据覆盖的子袋已被暂停',
        test: bag.test, revision: bag.blocked.revision,
      })
    }
    // A bag may be physically in stock yet already committed to a specific
    // deal. A different final buyer scanning it must not be told "可交接".
    if (canHandover && (bag.transferId || bag.pickupId)) {
      const transfer = bag.transferId ? this.transfers.get(bag.transferId) : undefined
      const pickup = bag.pickupId ? this.pickups.get(bag.pickupId) : undefined
      canHandover = false
      reason = pickup
        ? '该袋已在提货单 ' + pickup.id + ' 中，不能重复交接'
        : '该袋已进入转让 ' + (transfer?.id ?? bag.transferId) + '（' + (transfer?.status ?? '未知') + '）'
      review.push({
        field: 'reservation',
        reason: '该袋已被特定交易占用，能否交接需向仓库和市场确认',
        transfer: bag.transferId, pickup: bag.pickupId,
        buyer: transfer?.buyer ?? null,
      })
    }
    if (bag.splitId) {
      // A superseded parent is never a second credential; even when scanning a
      // child, the warehouse split record remains a point to confirm.
      if (!review.some(item => item.field === 'split')) {
        review.push({ field: 'split', reason: '拆袋和损耗以仓库记录为准', split: bag.splitId })
      }
    }
    if (bag.codeHistory.length > 1) {
      if (!review.some(item => item.field === 'code_history')) {
        review.push({ field: 'code_history', reason: '袋码变更以仓库记录为准', history: clone(bag.codeHistory) })
      }
    }
    if (bag.pledge === null && bag.codeHistory.some(item => item.reason === 'pledge_release')) {
      review.push({ field: 'pledge', reason: '解押只解除限制，重分、拆袋和重贴码仍以仓库记录为准' })
    }

    const notices = this.notices.filter(notice =>
      notice.bag === bag.id && !notice.acknowledged &&
      (!notice.receiver || notice.receiver === bag.receiver))
    return {
      code,
      found: true,
      credential,
      currentCode: bag.code,
      bag: {
        bag: bag.id,
        code: bag.code,
        lot: bag.lot,
        grove: bag.grove,
        intake: bag.intake,
        grade: bag.grade,
        g: bag.declaredG,
        owner: bag.owner,
        status: bag.status,
        location: bag.location,
        pledge: this.activePledge(bag)?.id ?? null,
        transfer: bag.transferId,
        pickup: bag.pickupId,
        load: bag.loadId,
        receiver: bag.receiver,
      },
      origin: {
        lot: bag.lot,
        grove: bag.grove,
        intake: bag.intake,
        test: test ? {
          test: test.id,
          grade: test.grade,
          revision: test.revision,
          status: test.status,
          scope: clone(test.scope),
          weighedG: test.weighedG,
          sampledAt: test.sampledAt,
          withdrawn: clone(test.withdrawn),
        } : null,
        // The full chain from the original intake bag to this physical unit,
        // so a leaf bag can always be traced back to the weighing voucher.
        lineage: this.ancestry(bag).map(item => ({
          bag: item.id,
          code: item.code,
          g: item.declaredG,
          test: item.test,
          status: item.status,
          split: item.splitId,
        })),
      },
      canHandover,
      reason,
      successors,
      needsWarehouseConfirmation: review,
      notices: clone(notices),
      scannedAt: this.now(),
    }
  },

  // --------------------------------------------------------- warehouse review

  /**
   * Only the warehouse can resolve a blocked or post-hand-over flagged bag.
   * It may restore the bag to stock, re-grade it under a new test, or keep it
   * quarantined. A restore never rewrites the original scan history.
   */
  reviewBag(bagId, input, actor) {
    requireRole(actor, 'warehouse')
    const bag = this.findBag(bagId)
    if (!bag.blocked && !bag.hold && bag.status !== 'quarantine') {
      throw conflict('NOT_BLOCKED', '该袋没有被检验证据停用，无需复核：' + bag.id)
    }
    const decision = asText(input.decision, 'decision')
    if (!['restore', 'quarantine', 'regrade'].includes(decision)) {
      throw invalid('decision 必须是 restore、quarantine 或 regrade')
    }
    const note = asText(input.note, 'note', { optional: true }) ?? null
    const at = this.now()
    const previous = { blocked: clone(bag.blocked), hold: clone(bag.hold), status: bag.status }

    if (decision === 'regrade') {
      const testId = asId(input.test, 'test')
      const test = this.findTest(testId)
      if (!this.testCovers(test, bag)) {
        throw conflict('TEST_SCOPE', '新检验证据 ' + testId + ' 不覆盖袋 ' + bag.id)
      }
      if (test.status !== 'active') throw conflict('TEST_WITHDRAWN', '新检验证据已失效：' + testId)
      if (test.weighedG !== bag.declaredG) {
        throw conflict('WEIGHT_MISMATCH', '新检验证据的称重与袋重不一致')
      }
      // Re-grading must not silently break a committed deal's acceptance grade.
      const transfer = bag.transferId ? this.transfers.get(bag.transferId) : undefined
      if (transfer && transfer.status !== 'cancelled' && test.grade !== transfer.targetGrade) {
        throw conflict('REGRADE_CONFLICTS_TRANSFER',
          '新等级 ' + test.grade + ' 与转让 ' + transfer.id + ' 的验收等级 ' + transfer.targetGrade + ' 冲突，需先处理该转让',
          { transfer: transfer.id, targetGrade: transfer.targetGrade, newGrade: test.grade })
      }
      bag.test = testId
      bag.grade = test.grade
    }

    if (decision === 'quarantine') {
      bag.blocked = null
      bag.hold = null
      bag.status = 'quarantine'
      bag.location = 'warehouse:quarantine'
    } else {
      // restore / regrade
      bag.blocked = null
      bag.hold = null
      if (bag.status === 'quarantine') bag.status = 'in_stock'
      if (bag.status !== 'loaded' && bag.status !== 'delivered') {
        bag.status = 'in_stock'
        bag.location = 'warehouse'
      }
    }
    if (bag.pickupId) {
      const pickup = this.pickups.get(bag.pickupId)
      const line = pickup?.lines.find(item => item.bag === bag.id)
      if (line && line.state === 'blocked' && decision !== 'quarantine') line.state = 'pending'
    }
    bag.version += 1
    bag.codeHistory.push({
      code: bag.code, at, reason: 'warehouse_review', decision, note,
      actor: { id: actor.id, role: actor.role },
    })
    const record = {
      id: this.nextId('REVIEW'),
      at,
      bag: bag.id,
      decision,
      note,
      previous,
      by: { id: actor.id, role: actor.role },
    }
    this.reviews ??= []
    this.reviews.push(record)
    this.record('bag.reviewed', actor, {
      bag: bag.id, decision, note, previousStatus: previous.status, status: bag.status,
    })
    return { review: clone(record), bag: this.bagView(bag) }
  },

  reviewNotice(noticeId, input, actor) {
    requireRole(actor, 'warehouse')
    const notice = this.notices.find(item => item.id === noticeId)
    if (!notice) throw notFoundError('复核通知', noticeId)
    if (notice.acknowledged) throw conflict('NOTICE_ACKNOWLEDGED', '该通知已确认：' + noticeId)
    notice.acknowledged = true
    notice.acknowledgedAt = this.now()
    notice.acknowledgedBy = { id: actor.id, role: actor.role }
    notice.acknowledgedNote = asText(input.note, 'note', { optional: true }) ?? null
    this.record('notice.acknowledged', actor, { notice: notice.id, bag: notice.bag })
    return clone(notice)
  },

  // ------------------------------------------------------- partner reconcile
  /**
   * Reconcile a warehouse packing record fetched from the partner. The record
   * is treated as the warehouse's claim: we apply it if it is consistent with
   * our physical bag ledger, otherwise we return review items instead of
   * silently loading goods that are not on the pickup.
   */
  applyPackingRecord(consignment, record, actor) {
    requireRole(actor, 'warehouse')
    if (!record || typeof record !== 'object') throw invalid('对接回报必须是对象')
    const phase = record.phase
    if (phase === 'split') {
      const parent = record.parent
      const bag = this.bags.get(parent) ?? this.codeOwner(parent)
      const issues = []
      if (!bag) {
        return {
          consignment, phase, status: 'needs_review',
          issues: [{ code: 'UNKNOWN_PARENT', message: '仓库回报的母袋不在本地台账：' + parent }],
          record,
        }
      }
      if (bag.status === 'void') {
        const split = this.splits.get(bag.splitId)
        const same = split && JSON.stringify(split.parts.map(item => [item.bag, item.g, item.code])) ===
          JSON.stringify((record.parts ?? []).map(item => [item.bag, item.g, item.code])) &&
          split.lossG === (record.lossG ?? 0)
        return {
          consignment, phase, status: same ? 'already_applied' : 'needs_review',
          split: split ? clone(split) : null,
          issues: same ? [] : [{ code: 'SPLIT_RECORD_CONFLICT', message: '本地拆分记录与仓库回报不一致' }],
          record,
        }
      }
      try {
        const result = this.splitBag(bag.id, {
          parts: record.parts,
          lossG: record.lossG ?? 0,
          lossReason: '仓库对接回报 ' + phase,
        }, actor)
        return { consignment, phase, status: 'applied', result, record }
      } catch (error) {
        if (error instanceof DomainError) {
          return {
            consignment, phase, status: 'needs_review',
            issues: [{ code: error.code, message: error.message, details: error.details }],
            record,
          }
        }
        throw error
      }
    }
    if (phase === 'loaded') {
      const pickup = this.findPickupByConsignment(consignment)
      if (!pickup) {
        return {
          consignment, phase, status: 'needs_review',
          issues: [{ code: 'NO_PICKUP', message: '本地没有该委托的提货单，不能按回报装车' }],
          record,
        }
      }
      const manifest = record.manifest ?? record.load
      if (manifest && this.loadsByManifest?.has(manifest)) {
        return {
          consignment, phase, status: 'already_applied',
          load: this.loadView(this.loads.get(this.loadsByManifest.get(manifest))),
          issues: [], record,
        }
      }
      try {
        const load = this.loadPickup(pickup.id, {
          manifest,
          carrier: record.carrier ?? 'warehouse-partner',
          bags: record.bags,
        }, actor)
        return { consignment, phase, status: 'applied', load, record }
      } catch (error) {
        if (error instanceof DomainError) {
          return {
            consignment, phase, status: 'needs_review',
            issues: [{ code: error.code, message: error.message, details: error.details }],
            record,
          }
        }
        throw error
      }
    }
    return {
      consignment, phase, status: 'needs_review',
      issues: [{ code: 'UNKNOWN_PHASE', message: '未知的仓库回报阶段：' + String(phase) }],
      record,
    }
  },
}

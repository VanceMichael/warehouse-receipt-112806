import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import {
  asArray, asGrams, asId, asNonNegativeGrams, asText, clone, notFoundError,
  requireRole, unique,
} from './core.mjs'
import { conflict, invalid } from './errors.mjs'
import { marketMethods } from './market.mjs'

const FIXTURE = name => new URL('../fixtures/' + name + '.json', import.meta.url)

function loadJson(name) {
  return JSON.parse(readFileSync(FIXTURE(name), 'utf8'))
}

/**
 * In-memory domain service with an append-only audit trail.
 *
 * The physical bag is the unit of truth. A receipt line ("余量") never
 * authorises a hand-over by itself: only an identified bag or a
 * warehouse-recorded child bag can be allocated, pledged, picked up or loaded.
 */
export class WarehouseService {
  constructor({ clock = () => Date.now(), seed = true } = {}) {
    this.clock = clock
    this.bags = new Map()
    this.tests = new Map()
    this.splits = new Map()
    this.pledges = new Map()
    this.listings = new Map()
    this.transfers = new Map()
    this.pickups = new Map()
    this.loads = new Map()
    this.settlements = new Map()
    this.loadsByManifest = new Map()
    this.consignments = new Map()
    this.notices = []
    this.events = []
    this.codeIndex = new Map()
    this.childrenOf = new Map()
    this.seq = 0
    if (seed) this.seedFixtures()
  }

  // ---------------------------------------------------------------- helpers

  now() {
    return new Date(this.clock()).toISOString()
  }

  nextId(prefix, map = new Map()) {
    let id
    do {
      id = prefix + '-' + randomUUID().slice(0, 8).toUpperCase()
    } while (map.has(id))
    return id
  }

  record(type, actor, details = {}) {
    const event = {
      seq: ++this.seq,
      type,
      at: this.now(),
      actor: actor ? { id: actor.id, role: actor.role } : null,
      ...clone(details),
    }
    this.events.push(event)
    return event
  }

  findBag(bagId) {
    const bag = this.bags.get(bagId)
    if (!bag) throw notFoundError('袋', bagId)
    return bag
  }

  findTest(testId) {
    const test = this.tests.get(testId)
    if (!test) throw notFoundError('检验证据', testId)
    return test
  }

  findTransfer(transferId) {
    const transfer = this.transfers.get(transferId)
    if (!transfer) throw notFoundError('转让', transferId)
    return transfer
  }

  findPickup(pickupId) {
    const pickup = this.pickups.get(pickupId)
    if (!pickup) throw notFoundError('提货单', pickupId)
    return pickup
  }

  findPledge(pledgeId) {
    const pledge = this.pledges.get(pledgeId)
    if (!pledge) throw notFoundError('质押', pledgeId)
    return pledge
  }

  codeOwner(code) {
    const bagId = this.codeIndex.get(code)
    return bagId ? this.bags.get(bagId) : undefined
  }

  assertCodeFree(code) {
    if (this.codeIndex.has(code)) throw conflict('CODE_TAKEN', '袋码已被使用：' + code)
  }

  activePledge(bag) {
    if (!bag.pledge) return null
    const pledge = this.pledges.get(bag.pledge)
    return pledge && pledge.status === 'active' ? pledge : null
  }

  descendants(bagId) {
    const out = []
    const queue = [...(this.childrenOf.get(bagId) ?? [])]
    while (queue.length > 0) {
      const id = queue.shift()
      const bag = this.bags.get(id)
      if (!bag) continue
      out.push(bag)
      queue.push(...(this.childrenOf.get(id) ?? []))
    }
    return out
  }

  ancestry(bag) {
    const chain = []
    let current = bag
    while (current) {
      chain.unshift(current)
      current = current.parentId ? this.bags.get(current.parentId) : undefined
    }
    return chain
  }

  assertStockUnit(bag, operation) {
    if (bag.status === 'void') {
      throw conflict('BAG_SUPERSEDED', '该袋已因拆分失效，不能' + operation + '：' + bag.id)
    }
    if (bag.status === 'loaded') {
      throw conflict('BAG_LOADED', '该袋已交给承运人，不能' + operation + '：' + bag.id)
    }
    if (bag.status === 'delivered') {
      throw conflict('BAG_DELIVERED', '该袋已交割，不能' + operation + '：' + bag.id)
    }
    if (bag.status === 'cancelled') {
      throw conflict('BAG_CANCELLED', '该袋已取消，不能' + operation + '：' + bag.id)
    }
    if (bag.status === 'quarantine') {
      throw conflict('BAG_QUARANTINED', '该袋在仓库隔离中，不能' + operation + '：' + bag.id)
    }
    if (bag.status === 'blocked' || bag.blocked || bag.hold) {
      throw conflict('BAG_BLOCKED', '该袋已被检验证据停用，不能' + operation + '：' + bag.id)
    }
    if (bag.status !== 'in_stock') {
      throw conflict('BAG_UNAVAILABLE', '该袋当前状态为 ' + bag.status + '，不能' + operation + '：' + bag.id)
    }
  }

  assertNoPledge(bag, operation) {
    const pledge = this.activePledge(bag)
    if (pledge) {
      throw conflict('BAG_PLEDGED', '该袋仍在质押 ' + pledge.id + '，不能' + operation + '：' + bag.id)
    }
  }

  /** Evidence applies to the bag it was taken from and to any later split
   *  descendants, without rewriting the historical scope array. */
  testCovers(test, bag) {
    return test.scope.includes(bag.id) || this.ancestry(bag).some(item => test.scope.includes(item.id))
  }

  // ------------------------------------------------------------- seed data

  seedFixtures() {
    const origin = loadJson('origin')
    const warehouse = loadJson('warehouse')
    const listings = loadJson('listings')
    for (const [id, test] of Object.entries(origin.tests)) {
      if (!this.tests.has(id)) this.registerTest({ ...test, id })
    }
    for (const item of warehouse) {
      this.addBag({
        ...item,
        grove: origin.lots[item.lot]?.grove,
        intake: origin.lots[item.lot]?.intake,
      })
    }
    for (const listing of listings.listings) this.addListing(listing)
  }

  // ------------------------------------------------------------- bag intake

  registerTest(input) {
    const id = asId(input.id ?? input.test, 'test.id')
    if (this.tests.has(id)) throw conflict('TEST_EXISTS', '检验证据已存在：' + id)
    const test = {
      id,
      bag: asId(input.bag, 'test.bag'),
      lot: asText(input.lot, 'test.lot', { optional: true }),
      grade: asText(input.grade, 'test.grade'),
      scope: unique(asArray(input.scope, 'test.scope', { optional: true }).map(item => asId(item, 'test.scope[]')), 'test.scope'),
      weighedG: asGrams(input.weighedG, 'test.weighedG'),
      revision: Number.isSafeInteger(input.revision) ? input.revision : 1,
      status: 'active',
      sampledAt: asText(input.sampledAt, 'test.sampledAt', { optional: true }),
      withdrawn: null,
    }
    if (test.scope.length === 0) test.scope.push(test.bag)
    this.tests.set(id, test)
    return test
  }

  addBag(input) {
    const id = asId(input.bag ?? input.id, 'bag')
    if (this.bags.has(id)) throw conflict('BAG_EXISTS', '袋已存在：' + id)
    const lot = asId(input.lot, 'lot')
    const testId = asId(input.test, 'test')
    let test = this.tests.get(testId)
    if (!test) {
      test = this.registerTest({
        id: testId,
        bag: id,
        lot,
        grade: input.grade,
        scope: [id],
        weighedG: input.weighedG ?? input.g,
        sampledAt: input.sampledAt,
      })
    }
    if (test.bag !== id && !test.scope.includes(id)) {
      throw conflict('TEST_SCOPE', '检验证据 ' + testId + ' 不覆盖袋 ' + id)
    }
    if (test.status !== 'active') {
      throw conflict('TEST_WITHDRAWN', '检验证据已失效，不能用于入库登记：' + testId)
    }
    const code = asId(input.code, 'code')
    this.assertCodeFree(code)
    const weight = asGrams(input.g, 'g')
    if (test.weighedG !== weight) {
      throw conflict('WEIGHT_MISMATCH',
        '袋重 ' + weight + 'g 与称重凭证 ' + testId + ' 的 ' + test.weighedG + 'g 不一致')
    }
    const bag = {
      id,
      lot,
      grove: asText(input.grove, 'grove', { optional: true }),
      intake: asText(input.intake, 'intake', { optional: true }),
      test: testId,
      grade: asText(input.grade, 'grade'),
      declaredG: weight,
      code,
      owner: asId(input.owner, 'owner'),
      status: 'in_stock',
      location: 'warehouse',
      rootId: id,
      parentId: null,
      splitId: null,
      pledge: null,
      transferId: null,
      pickupId: null,
      loadId: null,
      receiver: null,
      blocked: null,
      hold: null,
      settlementId: null,
      codeHistory: [{ code, at: this.now(), reason: 'intake', actor: null }],
      version: 1,
      createdAt: this.now(),
    }
    this.bags.set(id, bag)
    this.codeIndex.set(code, id)
    this.childrenOf.set(id, new Set())
    this.record('bag.intake', { id: 'system', role: 'warehouse' }, {
      bag: id, code, lot, test: testId, g: weight, grade: bag.grade,
    })
    return bag
  }

  // ---------------------------------------------------------------- queries

  bagView(bag) {
    return {
      bag: bag.id,
      code: bag.code,
      lot: bag.lot,
      grove: bag.grove,
      intake: bag.intake,
      test: bag.test,
      grade: bag.grade,
      g: bag.declaredG,
      owner: bag.owner,
      status: bag.status,
      location: bag.location,
      pledge: bag.pledge,
      transfer: bag.transferId,
      pickup: bag.pickupId,
      load: bag.loadId,
      receiver: bag.receiver,
      parent: bag.parentId,
      root: bag.rootId,
      split: bag.splitId,
      blocked: clone(bag.blocked),
      hold: clone(bag.hold),
      settlement: bag.settlementId,
      version: bag.version,
      codeHistory: clone(bag.codeHistory),
    }
  }

  listBags(filter = {}) {
    return [...this.bags.values()]
      .filter(bag => !filter.status || bag.status === filter.status)
      .filter(bag => !filter.owner || bag.owner === filter.owner)
      .filter(bag => !filter.lot || bag.lot === filter.lot)
      .filter(bag => !filter.grade || bag.grade === filter.grade)
      .map(bag => this.bagView(bag))
  }

  getBag(bagId) {
    return this.bagView(this.findBag(bagId))
  }

  getTest(testId) {
    return clone(this.findTest(testId))
  }

  listEvents(since = 0) {
    return this.events.filter(event => event.seq > since).map(clone)
  }

  listNotices(filter = {}) {
    return this.notices
      .filter(notice => !filter.receiver || notice.receiver === filter.receiver)
      .filter(notice => !filter.bag || notice.bag === filter.bag)
      .filter(notice => !filter.transfer || notice.transfer === filter.transfer)
      .filter(notice => !filter.buyer || notice.buyer === filter.buyer)
      .map(clone)
  }

  // ------------------------------------------------------------------- split

  /**
   * Splitting is the only way to create a new physical unit and only the
   * warehouse may do it. The parent's weight must be fully accounted for by
   * child weights plus a registered loss; an unregistered remainder can never
   * be listed.
   */
  splitBag(bagId, input, actor) {
    requireRole(actor, 'warehouse')
    const bag = this.findBag(bagId)
    this.assertStockUnit(bag, '拆分')
    this.assertNoPledge(bag, '拆分')
    if (bag.transferId || bag.pickupId) {
      throw conflict('BAG_ALLOCATED', '该袋已在转让或提货流程中，不能拆分：' + bag.id)
    }
    const parts = asArray(input.parts, 'parts')
    if (parts.length === 0) throw invalid('parts 至少包含一个子袋')
    if (parts.length > 100) throw invalid('parts 过多')
    const lossG = asNonNegativeGrams(input.lossG ?? 0, 'lossG')
    const total = parts.reduce((sum, part) => sum + asGrams(part.g, 'parts[].g'), 0)
    if (total + lossG !== bag.declaredG) {
      throw conflict('SPLIT_NOT_BALANCED',
        '子袋合计 ' + total + 'g 加损耗 ' + lossG + 'g 不等于母袋 ' + bag.declaredG + 'g；未登记的差额不能挂牌',
        { parentG: bag.declaredG, partsG: total, lossG, differenceG: bag.declaredG - total - lossG })
    }

    const splitId = this.nextId('SPLIT', this.splits)
    const usedBagIds = new Set([bag.id])
    const usedCodes = new Set([bag.code])
    const prepared = parts.map((part, index) => {
      const childId = part.bag === undefined
        ? bag.id + (index < 26
            ? String.fromCharCode(65 + index)
            : String(index + 1).padStart(2, '0'))
        : asId(part.bag, 'parts[].bag')
      if (usedBagIds.has(childId) || this.bags.has(childId)) {
        throw conflict('BAG_EXISTS', '子袋标识重复或已存在：' + childId)
      }
      usedBagIds.add(childId)
      const code = part.code === undefined
        ? 'QR' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()
        : asId(part.code, 'parts[].code')
      if (usedCodes.has(code)) throw conflict('CODE_TAKEN', '袋码重复：' + code)
      usedCodes.add(code)
      this.assertCodeFree(code)
      return { childId, code, g: asGrams(part.g, 'parts[].g') }
    })

    const at = this.now()
    const split = {
      id: splitId,
      parent: bag.id,
      parentCode: bag.code,
      parentG: bag.declaredG,
      test: bag.test,
      testRevision: this.findTest(bag.test).revision,
      parts: prepared.map(item => ({ bag: item.childId, code: item.code, g: item.g })),
      lossG,
      lossReason: input.lossReason === undefined ? null : asText(input.lossReason, 'lossReason'),
      performedBy: { id: actor.id, role: actor.role },
      at,
      revision: 1,
    }
    this.splits.set(splitId, split)

    const children = []
    for (const item of prepared) {
      const child = {
        id: item.childId,
        lot: bag.lot,
        grove: bag.grove,
        intake: bag.intake,
        test: bag.test,
        grade: bag.grade,
        declaredG: item.g,
        code: item.code,
        owner: bag.owner,
        status: 'in_stock',
        location: 'warehouse',
        rootId: bag.rootId,
        parentId: bag.id,
        splitId,
        pledge: null,
        transferId: null,
        pickupId: null,
        loadId: null,
        receiver: null,
        blocked: null,
        hold: null,
        settlementId: null,
        codeHistory: [{ code: item.code, at, reason: 'split', actor: { id: actor.id, role: actor.role } }],
        version: 1,
        createdAt: at,
      }
      this.bags.set(child.id, child)
      this.codeIndex.set(child.code, child.id)
      this.childrenOf.get(bag.id).add(child.id)
      this.childrenOf.set(child.id, new Set())
      const test = this.findTest(bag.test)
      if (!test.scope.includes(child.id)) test.scope.push(child.id)
      children.push(child)
    }

    bag.status = 'void'
    bag.splitId = splitId
    bag.version += 1
    bag.codeHistory.push({
      code: bag.code, at, reason: 'superseded_by_split',
      split: splitId, actor: { id: actor.id, role: actor.role },
    })

    this.record('bag.split', actor, {
      split: splitId, parent: bag.id, parentCode: bag.code,
      parts: prepared.map(item => ({ bag: item.childId, code: item.code, g: item.g })),
      lossG, lossReason: split.lossReason, parentG: bag.declaredG,
    })
    return {
      split: clone(split),
      parent: this.bagView(bag),
      children: children.map(child => this.bagView(child)),
    }
  }

  retagBag(bagId, input, actor) {
    requireRole(actor, 'warehouse')
    const bag = this.findBag(bagId)
    if (bag.status === 'void') throw conflict('BAG_SUPERSEDED', '已拆分失效的袋不能再重贴码')
    if (bag.status === 'loaded') throw conflict('BAG_LOADED', '已交给承运人的袋不能重贴码')
    if (bag.status === 'delivered') throw conflict('BAG_DELIVERED', '已交割的袋不能重贴码')
    const code = asId(input.code, 'code')
    if (code === bag.code) throw conflict('CODE_SAME', '新袋码与原袋码相同')
    this.assertCodeFree(code)
    const previous = bag.code
    const at = this.now()
    bag.code = code
    bag.version += 1
    bag.codeHistory.push({
      code, at, reason: 'retag', previous,
      actor: { id: actor.id, role: actor.role },
      note: asText(input.note, 'note', { optional: true }),
    })
    this.codeIndex.set(code, bag.id)
    // Any still-open pickup line must show the current code the warehouse will
    // actually scan at the door; historical code history stays intact.
    if (bag.pickupId) {
      const pickup = this.pickups.get(bag.pickupId)
      const line = pickup?.lines.find(item => item.bag === bag.id)
      if (line && line.state !== 'delivered' && line.state !== 'cancelled') line.code = code
    }
    this.record('bag.retag', actor, { bag: bag.id, previous, code, note: input.note ?? null })
    return this.bagView(bag)
  }

  // -------------------------------------------------------- evidence changes

  /**
   * A negative re-inspection stops every unit covered by the same evidence,
   * including children created under it. Bags already handed to a carrier keep
   * their scan record and are flagged to the actual receiver instead of
   * silently disappearing. Independent bags are untouched and may still leave.
   */
  withdrawEvidence(testId, input, actor) {
    requireRole(actor, 'warehouse')
    const test = this.findTest(testId)
    if (test.status !== 'active') throw conflict('TEST_WITHDRAWN', '检验证据已失效：' + testId)
    const revision = input.revision
    if (!Number.isSafeInteger(revision) || revision <= test.revision) {
      throw conflict('REVISION_STALE', 'revision 必须大于当前版本 ' + test.revision,
        { currentRevision: test.revision })
    }
    const scope = input.scope === undefined
      ? [...test.scope]
      : unique(asArray(input.scope, 'scope').map(item => asId(item, 'scope[]')), 'scope')
    if (scope.length === 0) throw invalid('scope 不能为空')
    const reason = asText(input.reason, 'reason', { optional: true }) ?? 'grade_withdrawn'
    const scopeSet = new Set(scope)
    const at = this.now()

    const affected = []
    for (const bag of this.bags.values()) {
      if (bag.test !== testId) continue
      const inScope = scopeSet.has(bag.id) || scopeSet.has(bag.rootId) ||
        this.ancestry(bag).some(item => scopeSet.has(item.id))
      if (inScope) affected.push(bag)
    }
    if (affected.length === 0) {
      throw conflict('NO_AFFECTED_BAGS', '该证据范围内没有在库袋：' + scope.join(','))
    }

    const resolved = { at, revision, scope, reason, actor: { id: actor.id, role: actor.role } }
    // A withdrawal is final for this evidence. Later corrections go through
    // bag-level warehouse review or a new inspection, never by re-opening the
    // same test and quietly widening/narrowing its historical scope.
    test.status = 'withdrawn'
    test.revision = revision
    test.withdrawn = resolved

    const blocked = []
    const flagged = []
    const notices = []
    for (const bag of affected) {
      if (bag.status === 'void' || bag.status === 'cancelled') continue
      if (bag.status === 'loaded' || bag.status === 'delivered') {
        bag.hold = {
          test: testId, revision, reason, at,
          previousGrade: bag.grade,
          message: '装车后复检否定等级，需仓库与实际收货方核对',
        }
        flagged.push(this.bagView(bag))
        const transfer = bag.transferId ? this.transfers.get(bag.transferId) : undefined
        const notice = {
          id: this.nextId('NOTICE'),
          at,
          kind: 'grade_withdrawn_after_handover',
          bag: bag.id,
          code: bag.code,
          test: testId,
          revision,
          receiver: bag.receiver,
          buyer: transfer?.buyer ?? null,
          load: bag.loadId,
          transfer: bag.transferId,
          message: '袋 ' + bag.id + '（码 ' + bag.code + '）已交给 ' + (bag.receiver ?? '承运人') +
            '，之后复检否定了检验 ' + testId + ' 的等级；请仓库联系实际收货方核对。',
          acknowledged: false,
        }
        this.notices.push(notice)
        notices.push(notice)
        continue
      }
      if (bag.status === 'blocked' && bag.blocked) continue
      const previousStatus = bag.status
      bag.blocked = { test: testId, revision, reason, at, previousStatus }
      bag.status = 'blocked'
      bag.version += 1
      if (bag.pickupId) {
        const pickup = this.pickups.get(bag.pickupId)
        const line = pickup?.lines.find(item => item.bag === bag.id)
        if (line && (line.state === 'pending' || line.state === 'open')) line.state = 'blocked'
      }
      blocked.push(this.bagView(bag))
    }

    const event = this.record('evidence.withdrawn', actor, {
      test: testId, revision, scope, reason,
      blocked: blocked.map(item => item.bag),
      flagged: flagged.map(item => item.bag),
      notices: notices.map(item => item.id),
    })
    return {
      test: clone(test),
      affected: affected.map(item => item.id),
      blocked,
      flagged,
      notices: clone(notices),
      event: event.seq,
    }
  }

  // ---------------------------------------------------------------- pledges

  createPledge(input, actor) {
    requireRole(actor, 'pledgee')
    const pledgee = actor.role === 'admin'
      ? asId(input.pledgee, 'pledgee')
      : actor.id
    if (input.pledgee !== undefined && input.pledgee !== pledgee) {
      throw conflict('FORBIDDEN', '质权方只能以自身名义登记质押')
    }
    const bagIds = unique(asArray(input.bags, 'bags').map(item => asId(item, 'bags[]')), 'bags')
    if (bagIds.length === 0) throw invalid('bags 不能为空')
    let pledgeId = input.pledge === undefined ? undefined : asId(input.pledge, 'pledge')
    if (pledgeId !== undefined && this.pledges.has(pledgeId)) {
      const existing = this.pledges.get(pledgeId)
      if (existing.status === 'active') throw conflict('PLEDGE_ACTIVE', '质押仍在生效：' + pledgeId)
      throw conflict('PLEDGE_EXISTS', '质押编号已使用：' + pledgeId)
    }
    pledgeId ??= this.nextId('L', this.pledges)
    const bags = bagIds.map(id => this.findBag(id))
    for (const bag of bags) {
      this.assertStockUnit(bag, '质押')
      this.assertNoPledge(bag, '质押')
      if (bag.transferId || bag.pickupId) {
        throw conflict('BAG_ALLOCATED', '该袋已在转让或提货流程中，不能质押：' + bag.id)
      }
    }
    const at = this.now()
    const pledge = {
      id: pledgeId,
      pledgee,
      bags: bagIds,
      status: 'active',
      createdAt: at,
      releasedAt: null,
      events: [{ action: 'hold', at, actor: { id: actor.id, role: actor.role }, bags: bagIds }],
    }
    for (const bag of bags) {
      bag.pledge = pledgeId
      bag.version += 1
    }
    this.pledges.set(pledgeId, pledge)
    this.record('pledge.hold', actor, { pledge: pledgeId, pledgee, bags: bagIds })
    return this.pledgeView(pledge)
  }

  releasePledge(pledgeId, input, actor) {
    requireRole(actor, 'pledgee')
    const pledge = this.findPledge(pledgeId)
    if (actor.role !== 'admin' && pledge.pledgee !== actor.id) {
      throw conflict('FORBIDDEN', '只能由该质押的质权方解押')
    }
    if (pledge.status !== 'active') throw conflict('PLEDGE_RELEASED', '质押已解除：' + pledgeId)
    const requested = input.bags === undefined
      ? [...pledge.bags]
      : unique(asArray(input.bags, 'bags').map(item => asId(item, 'bags[]')), 'bags')
    if (requested.length === 0) throw invalid('bags 不能为空')
    const at = this.now()
    const released = new Set()
    const warehouseRecords = []

    for (const id of requested) {
      const bag = this.findBag(id)
      const covered = [bag, ...this.descendants(bag.id)].filter(unit =>
        pledge.bags.includes(unit.id) && unit.pledge === pledgeId && !released.has(unit.id))
      if (covered.length === 0) {
        throw conflict('NOT_IN_PLEDGE', '袋不在该质押范围内：' + id)
      }
      for (const unit of covered) {
        unit.pledge = null
        unit.version += 1
        unit.codeHistory.push({
          code: unit.code, at, reason: 'pledge_release',
          pledge: pledgeId, actor: { id: actor.id, role: actor.role },
        })
        released.add(unit.id)
      }
      warehouseRecords.push(this.warehouseRecord(bag))
    }

    const remaining = pledge.bags.filter(id => {
      const bag = this.bags.get(id)
      return bag && bag.pledge === pledgeId
    })
    if (remaining.length === 0) {
      pledge.status = 'released'
      pledge.releasedAt = at
    }
    pledge.events.push({
      action: 'release', at, actor: { id: actor.id, role: actor.role },
      bags: [...released], remaining,
    })
    this.record('pledge.release', actor, { pledge: pledgeId, released: [...released], remaining })
    return {
      pledge: this.pledgeView(pledge),
      released: [...released],
      warehouseRecords,
      // Release only removes the restriction. Any weight redistribution,
      // splitting or re-tagging is whatever the warehouse actually recorded.
      note: '解押只解除限制；重量重分、拆袋和重贴码以仓库记录为准。',
    }
  }

  pledgeView(pledge) {
    return {
      pledge: pledge.id,
      pledgee: pledge.pledgee,
      bags: clone(pledge.bags),
      status: pledge.status,
      createdAt: pledge.createdAt,
      releasedAt: pledge.releasedAt,
      events: clone(pledge.events),
      activeBags: pledge.bags.filter(id => this.bags.get(id)?.pledge === pledge.id),
    }
  }

  getPledge(pledgeId) {
    return this.pledgeView(this.findPledge(pledgeId))
  }

  /** The warehouse's authoritative physical record for a bag, independent of
   *  any release action by the pledgee. */
  warehouseRecord(bag) {
    const split = bag.splitId ? this.splits.get(bag.splitId) : null
    return {
      bag: bag.id,
      code: bag.code,
      status: bag.status,
      g: bag.declaredG,
      grade: bag.grade,
      version: bag.version,
      codeHistory: clone(bag.codeHistory),
      parent: bag.parentId,
      split: split ? clone(split) : null,
      successors: this.descendants(bag.id).map(child => ({
        bag: child.id, code: child.code, g: child.declaredG, status: child.status,
      })),
      recordedAt: this.now(),
    }
  }
}

Object.assign(WarehouseService.prototype, marketMethods)

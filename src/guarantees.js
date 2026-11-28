// 履约担保：分项义务、释放申请与生效核对、共用设施管护覆盖、
// 降级后的冻结/补担保、旧单位业务凭单与对外运营确认单。
import { DomainError } from './errors.js'
import { certificateAt, qualifiedUsesAt } from './certificates.js'
import { coverageAt, uncoveredGaps, parcelTakeover } from './acceptances.js'

export function projectReleases(events) {
  const releases = new Map()
  const withdrawals = []
  const pendingResolutions = []
  for (const event of events) {
    if (event.type === 'guarantee.release-requested') {
      releases.set(event.data.id, { ...event.data, history: [{ at: event.at, effect: event.data.effect }] })
    }
    if (event.type === 'guarantee.release-synced') {
      const record = releases.get(event.data.id)
      if (record) {
        record.effect = event.data.effect
        record.executedOn = event.data.response?.executedOn ?? record.executedOn ?? null
        record.partnerResponse = event.data.response
        record.history.push({ at: event.at, effect: event.data.effect })
      }
    }
    if (event.type === 'inspection.withdrawn') withdrawals.push(event.data)
    if (event.type === 'declaration.pending-resolved') pendingResolutions.push(event.data)
  }
  return { releases, withdrawals, pendingResolutions }
}

/** 仍未关闭的待核项：评审产出的 pending 减去项目办已处理项。 */
export function openPendingItems(reviews, pendingResolutions) {
  const resolved = new Set(pendingResolutions.map(item => `${item.declarationId}|${item.parcel}|${item.use}`))
  return reviews
    .flatMap(review => review.pending.map(item => ({ declarationId: review.declarationId, ...item })))
    .filter(item => !resolved.has(`${item.declarationId}|${item.parcel}|${item.use}`))
}

function splitFen(total, parts) {
  if (parts.length === 1) return new Map([[parts[0], total]])
  const base = Math.floor(total / parts.length)
  const map = new Map(parts.map(use => [use, base]))
  map.set(parts[parts.length - 1], total - base * (parts.length - 1))
  return map
}

/** 地块/用途在 asOf 的证书状态：任一关联设施缺证即视为该用途被降级阻断。 */
function useCertification(landMap, byFacility, parcelId, use, asOf) {
  const parcel = landMap.parcels[parcelId]
  const facilityChecks = parcel.facilities.map(facility => ({
    facility,
    ...certificateAt(byFacility, { facility, use, parcel: parcelId, date: asOf }),
  }))
  const failed = facilityChecks.find(check => !check.qualified)
  return { qualified: !failed, facilityChecks, failedCheck: failed ?? null }
}

/**
 * 单份担保在 asOf 的完整状态。
 * 每份担保分别对应：管护义务、已实际接走的部分、以后才能释放的责任余额。
 */
export function guaranteeStatus({
  landMap, bond, byFacility, parcelAcceptances, maintenanceAcceptances,
  reviews, releases, withdrawals, pendingResolutions, asOf,
}) {
  const openPending = openPendingItems(reviews, pendingResolutions)
  const obligations = bond.obligations.map(obligation => assessObligation({
    landMap, obligation, byFacility, parcelAcceptances, maintenanceAcceptances,
    openPending, releases, withdrawals, reviews, asOf,
  }))
  const appliedFen = sum(obligations.map(o => o.appliedFen))
  const pendingFen = sum(obligations.map(o => o.unknownFen))
  return {
    bond: bond.bond,
    issuer: bond.issuer,
    asOf,
    totalFen: bond.obligations.reduce((sum, item) => sum + item.fen, 0),
    appliedFen,
    pendingFen,
    remainingFen: bond.obligations.reduce((sum, item) => sum + item.fen, 0) - appliedFen,
    obligations,
  }
}

function sum(values) {
  return values.reduce((acc, value) => acc + value, 0)
}

function releasesForUse(releases, ref, use) {
  return [...releases.values()].filter(r => r.ref === ref && r.use === use)
}

function latestWithdrawalOn(withdrawals, parcel, use) {
  const hits = withdrawals
    .filter(w => w.parcels.includes(parcel) && w.removedUses.includes(use))
    .map(w => w.effective)
    .sort()
  return hits.length ? hits[hits.length - 1] : null
}

function assessObligation({
  landMap, obligation, byFacility, parcelAcceptances, maintenanceAcceptances,
  openPending, releases, withdrawals, reviews, asOf,
}) {
  if (obligation.facility) {
    return assessFacilityObligation({
      landMap, obligation, byFacility, maintenanceAcceptances, releases, asOf,
    })
  }
  // 地块独立义务：按用途拆分份额，已接走部分与责任余额分列。
  const fenByUse = splitFen(obligation.fen, obligation.uses)
  const uses = obligation.uses.map(use => {
    const cert = useCertification(landMap, byFacility, obligation.parcel, use, asOf)
    const takeover = parcelTakeover(parcelAcceptances, { parcel: obligation.parcel, use, asOf })
    const hasPending = openPending.some(item => item.parcel === obligation.parcel && item.use === use)
    // 对应验收须已评审且该栏可签（无待核），才谈得上解除地块义务。
    const reviewedSignable = reviews.some(review =>
      review.signable.some(item => item.parcel === obligation.parcel && item.use === use))
    // 降级前已存在的书面接管构成既有权利，复查后可继续，只是不得新增激活。
    const withdrawnOn = latestWithdrawalOn(withdrawals, obligation.parcel, use)
    const grandfathered = !cert.qualified && takeover !== null &&
      (withdrawnOn === null || (takeover.acceptOn ?? '0000-00-00') <= withdrawnOn)
    const mine = releasesForUse(releases, obligation.ref, use)
    const appliedFen = sum(mine.filter(r => r.effect === 'applied').map(r => r.fen))
    const unknownFen = sum(mine.filter(r => r.effect === 'unknown').map(r => r.fen))
    const stopped = mine.some(r => r.effect === 'stopped')
    const useFen = fenByUse.get(use)

    const blockers = []
    if (!cert.qualified) blockers.push({ code: 'CERT_DOWNGRADED', detail: cert.failedCheck?.reason })
    if (!takeover) blockers.push({ code: 'NOT_TAKEN_OVER' })
    if (hasPending) blockers.push({ code: 'ACCEPTANCE_PENDING' })
    if (!reviewedSignable) blockers.push({ code: 'MISSING_ACCEPTANCE_REVIEW' })
    if (unknownFen > 0) blockers.push({ code: 'RELEASE_UNCONFIRMED' })

    let state = 'eligible'
    if (!cert.qualified && appliedFen > 0) state = 'top-up-required'
    else if (appliedFen >= useFen) state = 'released'
    else if (grandfathered) state = 'rights-continue'
    else if (!cert.qualified) state = 'activation-blocked'
    else if (blockers.some(b => b.code === 'RELEASE_UNCONFIRMED')) state = 'release-pending-confirmation'
    else if (blockers.length > 0) state = 'not-eligible'

    return {
      use,
      fen: useFen,
      appliedFen,
      unknownFen,
      remainingFen: useFen - appliedFen,
      qualified: cert.qualified,
      grandfathered,
      takeover: takeover ? { operator: takeover.operator, acceptOn: takeover.acceptOn ?? null, evidence: takeover.id } : null,
      hasOpenPending: hasPending,
      reviewedSignable,
      stoppedAttempt: stopped,
      blockers,
      state,
    }
  })
  return {
    ref: obligation.ref,
    kind: 'parcel',
    parcel: obligation.parcel,
    fen: obligation.fen,
    appliedFen: sum(uses.map(u => u.appliedFen)),
    unknownFen: sum(uses.map(u => u.unknownFen)),
    remainingFen: obligation.fen - sum(uses.map(u => u.appliedFen)),
    uses,
  }
}

function assessFacilityObligation({ landMap, obligation, byFacility, maintenanceAcceptances, releases, asOf }) {
  const facility = landMap.facilities[obligation.facility]
  // 共用义务要求的用途集合：依赖地块登记用途与设施管护要求的交集。
  const requiredUses = [...new Set(obligation.parcels.flatMap(parcelId =>
    landMap.parcels[parcelId].uses.filter(use => !facility.requiredHours || facility.requiredHours[use])))]

  const useStatuses = requiredUses.map(use => {
    const qualifiedNow = qualifiedUsesAt(byFacility, obligation.facility, asOf).has(use)
    const requiredHours = facility.requiredHours?.[use]
    let coverage = null
    let gaps = []
    let fullyCovered = false
    if (requiredHours) {
      coverage = coverageAt(maintenanceAcceptances, obligation.facility, use, requiredHours, asOf)
      gaps = uncoveredGaps(coverage, requiredHours)
      fullyCovered = gaps.length === 0 && coverage.coveredMinutes === coverage.requiredMinutes
    } else {
      // 未规定管护时段的设施：存在覆盖该用途的有效书面承接即视为覆盖。
      const active = maintenanceAcceptances.filter(
        item => item.facility === obligation.facility && item.uses.includes(use) &&
          (item.acceptOn === null || item.acceptOn <= asOf))
      coverage = { contributors: active.map(item => ({ id: item.id, operator: item.operator, acceptOn: item.acceptOn ?? null })), coveredMinutes: null, requiredMinutes: null }
      fullyCovered = active.length > 0
    }
    // 依赖该用途的各地块共用同一座设施：设施用途被有效承接即同时惠及全部依赖地块。
    const dependentParcels = obligation.parcels
      .map(parcelId => ({ parcel: parcelId, covered: fullyCovered }))
    return { use, qualifiedNow, fullyCovered, gaps, coverage, dependentParcels, requiredHours: requiredHours ?? null }
  })

  const mine = [...releases.values()].filter(r => r.ref === obligation.ref)
  const appliedFen = sum(mine.filter(r => r.effect === 'applied').map(r => r.fen))
  const unknownFen = sum(mine.filter(r => r.effect === 'unknown').map(r => r.fen))
  const downgraded = useStatuses.some(status => !status.qualifiedNow)
  const covered = useStatuses.every(status => status.fullyCovered)

  let state
  if (downgraded && appliedFen > 0) state = 'top-up-required'
  else if (appliedFen >= obligation.fen) state = 'released'
  else if (downgraded) state = 'activation-blocked'
  else if (unknownFen > 0) state = 'release-pending-confirmation'
  else if (covered) state = 'eligible'
  else state = 'not-eligible'

  return {
    ref: obligation.ref,
    kind: 'facility',
    facility: obligation.facility,
    parcels: obligation.parcels,
    fen: obligation.fen,
    appliedFen,
    unknownFen,
    remainingFen: obligation.fen - appliedFen,
    uses: useStatuses,
    state,
  }
}

/**
 * 旧单位业务凭单：仍需旧单位管护的时段在此可查。
 * 运营方签文不自动解除旧单位维护责任，只有并集覆盖后缺口才消失；
 * 同一时段两份重叠承担只算一份覆盖。
 */
export function maintenanceVoucher({ landMap, maintenanceAcceptances, asOf }) {
  const facilities = []
  for (const [facilityId, facility] of Object.entries(landMap.facilities)) {
    const uses = Object.entries(facility.requiredHours ?? {}).map(([use, requiredHours]) => {
      const coverage = coverageAt(maintenanceAcceptances, facilityId, use, requiredHours, asOf)
      const gaps = uncoveredGaps(coverage, requiredHours)
      return {
        use,
        requiredHours,
        dependents: facility.dependents,
        coveredUnion: coverage.union.map(([start, end]) => [toHHMM(start), toHHMM(end)]),
        contributors: coverage.contributors,
        coveredMinutes: coverage.coveredMinutes,
        requiredMinutes: coverage.requiredMinutes,
        oldUnitGaps: gaps,
        oldUnitStillResponsible: gaps.length > 0,
      }
    })
    facilities.push({ facility: facilityId, maintainer: facility.maintainer, asOf, uses })
  }
  return { asOf, facilities }
}

function toHHMM(value) {
  const hour = Math.floor(value / 60)
  const minute = value % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/**
 * 对外运营确认单：既反映 asOf 当下允许的范围，
 * 也保留接管方当时书面承担的义务与时段（历史可追溯）。
 */
export function confirmationSheet({ parcelAcceptances, maintenanceAcceptances, byFacility, landMap, asOf }) {
  const parcelLines = parcelAcceptances
    .filter(item => !item.acceptOn || item.acceptOn <= asOf)
    .flatMap(item => item.uses.map(use => {
      const check = useCertification(landMap, byFacility, item.parcel, use, asOf)
      return {
        kind: 'parcel',
        evidence: item.id,
        operator: item.operator,
        parcel: item.parcel,
        use,
        acceptedOn: item.acceptOn ?? null,
        acceptedScope: { parcel: item.parcel, uses: item.uses },
        currentlyAllowed: check.qualified,
        certification: check.qualified
          ? check.facilityChecks.map(c => ({ facility: c.facility, certificate: c.certificate.id }))
          : [],
        restriction: check.qualified ? null : '该用途的共用设施结论已被撤下，当下不得新增激活；既有权利按复查规则处理',
      }
    }))

  const maintenanceLines = maintenanceAcceptances
    .filter(item => item.acceptOn !== null && item.acceptOn <= asOf)
    .flatMap(item => item.uses.map(use => ({
      kind: 'maintenance',
      evidence: item.id,
      operator: item.operator,
      facility: item.facility,
      use,
      acceptedOn: item.acceptOn ?? null,
      acceptedScope: { facility: item.facility, uses: item.uses, maintenanceHours: item.maintenanceHours },
      currentlyAllowed: qualifiedUsesAt(byFacility, item.facility, asOf).has(use),
    })))

  return {
    asOf,
    parcelLines,
    maintenanceLines,
    note: '本单由书面接受事件投影生成；书面范围不可被检测撤项改写，当下允许范围按现行证书另算。',
  }
}

/** 降级后需要补充担保才能恢复的地块/用途，以及被阻断的新增激活。 */
export function topUpAndBlocked(status, withdrawals) {
  const topUps = []
  const blocked = []
  for (const obligation of status.obligations) {
    if (obligation.kind === 'parcel') {
      for (const use of obligation.uses) {
        if (use.state === 'top-up-required') {
          const since = withdrawalSince(withdrawals, obligation.parcel, use.use)
          topUps.push({ ref: obligation.ref, parcel: obligation.parcel, use: use.use, fen: use.appliedFen, since })
        }
        if (use.state === 'activation-blocked') {
          const since = withdrawalSince(withdrawals, obligation.parcel, use.use)
          blocked.push({ ref: obligation.ref, parcel: obligation.parcel, use: use.use, since, reason: '依赖不合格用途，不能新增激活' })
        }
      }
    } else {
      if (obligation.state === 'top-up-required') {
        topUps.push({ ref: obligation.ref, facility: obligation.facility, parcels: obligation.parcels, fen: obligation.appliedFen, since: withdrawals.at(-1)?.effective ?? null })
      }
      if (obligation.state === 'activation-blocked') {
        blocked.push({ ref: obligation.ref, facility: obligation.facility, parcels: obligation.parcels, since: withdrawals.at(-1)?.effective ?? null })
      }
    }
  }
  return { topUps, blocked }
}

function withdrawalSince(withdrawals, parcel, use) {
  const hit = [...withdrawals].reverse().find(w => w.parcels.includes(parcel) && w.removedUses.includes(use))
  return hit?.effective ?? null
}

/** 申请释放前的硬性校验：份额、余额、未确认申请不得重复释放。 */
export function assertReleaseRequestable(status, ref, use, fen) {
  const obligation = status.obligations.find(item => item.ref === ref)
  if (!obligation) throw new DomainError('UNKNOWN_OBLIGATION', `担保分项 ${ref} 不存在`, { status: 404 })
  if (obligation.kind === 'facility') {
    if (use !== undefined) throw new DomainError('USE_NOT_APPLICABLE', '共用设施义务不按用途拆分申请')
    if (obligation.state !== 'eligible') {
      throw new DomainError('NOT_RELEASABLE', `共用义务 ${ref} 当前状态 ${obligation.state}，不具备释放条件`, { details: obligation })
    }
    if (fen !== obligation.fen) {
      throw new DomainError('FEN_MISMATCH', `共用义务 ${ref} 只能整项释放 ${obligation.fen} 分`)
    }
    return
  }
  const useStatus = obligation.uses.find(item => item.use === use)
  if (!useStatus) throw new DomainError('UNKNOWN_USE', `分项 ${ref} 不含用途 ${use}`, { status: 404 })
  if (useStatus.state !== 'eligible') {
    throw new DomainError('NOT_RELEASABLE', `分项 ${ref}/${use} 当前状态 ${useStatus.state}`, { details: useStatus })
  }
  if (fen > useStatus.remainingFen || fen <= 0) {
    throw new DomainError('FEN_MISMATCH', `申请份额 ${fen} 超出可释放余额 ${useStatus.remainingFen}`)
  }
}

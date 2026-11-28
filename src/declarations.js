// 分区验收申报与移交评审。
// 地块可分批申报；同一份检测/设施证明可覆盖多个申报，
// 但每行的日期、边界、用途都单独核验。
// 交接前若运营方确认范围小于验收范围：可签部分与待核部分分别保留，
// 缺项交项目办处理。
import { DomainError } from './errors.js'
import { certificateAt } from './certificates.js'
import { parcelTakeover } from './acceptances.js'

export function projectDeclarations(events) {
  const declarations = new Map()
  const reviews = []
  for (const event of events) {
    if (event.type === 'declaration.submitted') {
      declarations.set(event.data.id, { ...event.data, lines: event.data.lines.map(line => ({ ...line })) })
    }
    if (event.type === 'declaration.reviewed') reviews.push(event.data)
  }
  return { declarations, reviews }
}

function assertKnownParcel(landMap, parcelId) {
  if (!landMap.parcels[parcelId]) {
    throw new DomainError('UNKNOWN_PARCEL', `地块 ${parcelId} 不在地块图中`, { status: 404 })
  }
}

/** 组装并校验一份申报（不落库），逐行做证书核验。 */
export function verifyDeclaration(landMap, byFacility, input) {
  if (!input || !input.id || !Array.isArray(input.lines) || input.lines.length === 0) {
    throw new DomainError('INVALID_DECLARATION', '申报需要 id 与至少一行明细')
  }
  const lines = input.lines.map(line => {
    assertKnownParcel(landMap, line.parcel)
    const parcel = landMap.parcels[line.parcel]
    const results = line.uses.map(use => {
      if (!parcel.uses.includes(use)) {
        return { use, qualified: false, reason: '该用途不在地块登记用途内' }
      }
      // 每个用途逐设施核验；地块可能关联多座共用设施。
      const facilityChecks = parcel.facilities.map(facility => {
        const check = certificateAt(byFacility, {
          facility, use, parcel: line.parcel, date: line.declaredOn,
        })
        return { facility, ...check }
      })
      const failed = facilityChecks.find(check => !check.qualified)
      if (failed) {
        return { use, qualified: false, reason: failed.reason, facilityChecks }
      }
      return {
        use,
        qualified: true,
        facilityChecks,
        certificates: facilityChecks.map(check => check.certificate.id),
      }
    })
    return { ...line, verification: results }
  })
  return { ...input, lines }
}

/**
 * 项目办评审：逐行核对运营方书面接管范围。
 * - 证书合格且运营方已接管该地块/用途 => signable（可签、可移交）
 * - 证书合格但运营方确认范围缺失/更小 => pending（待核，缺项由项目办处理）
 * - 证书不合格 => rejected
 * 交接前发现确认范围小于验收范围时，两类分别保留，不整单退回。
 */
export function reviewDeclaration({ declaration, parcelAcceptances, asOf }) {
  const signable = []
  const pending = []
  const rejected = []
  for (const line of declaration.lines) {
    for (const result of line.verification) {
      const item = {
        parcel: line.parcel,
        boundary: line.boundary ?? null,
        declaredOn: line.declaredOn,
        use: result.use,
      }
      if (!result.qualified) {
        rejected.push({ ...item, reason: result.reason })
        continue
      }
      const takeover = parcelTakeover(parcelAcceptances, {
        parcel: line.parcel, use: result.use, asOf,
      })
      if (!takeover) {
        pending.push({ ...item, reason: '运营方书面确认范围未覆盖该用途，缺项待核' })
      } else {
        signable.push({ ...item, operator: takeover.operator, acceptOn: takeover.acceptOn ?? null, evidence: takeover.id })
      }
    }
  }
  return { declarationId: declaration.id, reviewedOn: asOf, signable, pending, rejected }
}

/** 评审后某行是否仍处于待核（缺项未补齐）。 */
export function pendingItems(declarations, reviews) {
  return reviews.flatMap(review => review.pending.map(item => ({ declarationId: review.declarationId, ...item })))
}

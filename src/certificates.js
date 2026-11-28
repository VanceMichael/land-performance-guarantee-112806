// 检测与设施证明（纸面手续，只追加）。
// 复查撤下某一栏结论 = 新证书 supersedes 旧证书，新证书范围更窄；
// 撤项可以收窄合格用途，但永远不能改动运营方已书面接受的范围。
import { DomainError } from './errors.js'

/**
 * 重放证书事件，得到每张设施按生效日排序的证书链。
 * @returns {Map<string, Array<object>>}
 */
export function projectCertificates(events) {
  const byFacility = new Map()
  for (const event of events) {
    if (event.type !== 'inspection.recorded') continue
    const cert = event.data
    const list = byFacility.get(cert.facility) ?? []
    list.push(cert)
    byFacility.set(cert.facility, list)
  }
  for (const list of byFacility.values()) {
    list.sort((a, b) => a.effective.localeCompare(b.effective) || a.id.localeCompare(b.id))
  }
  return byFacility
}

/**
 * 在某一日期对某设施/用途/地块可核验的证书。
 * 以该日期“最新生效的整份证书”为准：后发证书一旦生效，被其 supersedes 的旧证书
 * 整体退出，即使旧证书仍列着该用途也不再合格（撤项即收窄合格范围）。
 * 每个申报可单独核验实际适用的日期、边界与用途。
 */
export function certificateAt(byFacility, { facility, use, parcel, date }) {
  const chain = (byFacility.get(facility) ?? []).filter(cert => cert.effective <= date)
  if (chain.length === 0) {
    return { qualified: false, certificate: null, reason: '无在该日期生效的设施证明' }
  }
  const current = chain[chain.length - 1]
  if (!current.uses.includes(use)) {
    return {
      qualified: false, certificate: current,
      reason: `现行证明 ${current.id} 已撤下用途 ${use} 的结论`,
    }
  }
  if (!current.parcels.includes(parcel)) {
    return {
      qualified: false, certificate: current,
      reason: `现行证明 ${current.id} 的适用边界不含地块 ${parcel}`,
    }
  }
  return { qualified: true, certificate: current }
}

/** 当前（asOf）某设施仍合格的用途集合，只按证书自身 parcels 汇总。 */
export function qualifiedUsesAt(byFacility, facility, asOf) {
  const chain = (byFacility.get(facility) ?? []).filter(cert => cert.effective <= asOf)
  if (chain.length === 0) return new Set()
  return new Set(chain[chain.length - 1].uses)
}

export function assertCertificateNarrowing(byFacility, cert) {
  if (!cert.supersedes) return
  const chain = byFacility.get(cert.facility) ?? []
  const prior = chain.find(item => item.id === cert.supersedes)
  if (!prior) {
    throw new DomainError('UNKNOWN_SUPERSEDED_CERT', `被撤换的证书 ${cert.supersedes} 不存在`, { status: 404 })
  }
  const droppedUse = prior.uses.filter(use => !cert.uses.includes(use))
  if (droppedUse.length === 0 && cert.uses.length > prior.uses.length) {
    throw new DomainError('CERT_SCOPE_EXPANDED', '复查结论只能维持或撤下用途栏，不能扩栏')
  }
  for (const parcel of cert.parcels) {
    if (!prior.parcels.includes(parcel)) {
      throw new DomainError('CERT_SCOPE_EXPANDED', '复查结论不能扩大适用边界')
    }
  }
}

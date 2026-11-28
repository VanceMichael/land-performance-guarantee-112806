// 项目办应用服务：所有命令只追加事件，所有查询由同一组投影计算，
// 保证“纸上签过的手续”和“后来仍由谁管护”在一处查清、且可回溯任意日期。
import { EventStore } from './store.js'
import { DomainError } from './errors.js'
import { projectCertificates, assertCertificateNarrowing, certificateAt } from './certificates.js'
import { projectAcceptances } from './acceptances.js'
import {
  projectDeclarations, verifyDeclaration, reviewDeclaration,
} from './declarations.js'
import {
  projectReleases, guaranteeStatus, maintenanceVoucher,
  confirmationSheet, topUpAndBlocked, assertReleaseRequestable,
} from './guarantees.js'
import { today } from './time.js'

export class ProjectOffice {
  constructor({ landMap, bond, store = new EventStore(), partner = null, clock = today } = {}) {
    if (!landMap || !bond) throw new Error('ProjectOffice 需要 landMap 与 bond 基础资料')
    this.landMap = landMap
    this.bond = bond
    this.store = store
    this.partner = partner
    this.clock = clock
  }

  async init() {
    await this.store.load()
    return this
  }

  #project() {
    const events = this.store.all()
    const byFacility = projectCertificates(events)
    const { parcelAcceptances, maintenanceAcceptances } = projectAcceptances(events)
    const { declarations, reviews } = projectDeclarations(events)
    const { releases, withdrawals, pendingResolutions } = projectReleases(events)
    return {
      events, byFacility, parcelAcceptances, maintenanceAcceptances,
      declarations, reviews, releases, withdrawals, pendingResolutions,
    }
  }

  #assertUniqueId(id) {
    const exists = this.store.all().some(event => event.data.id === id)
    if (exists) throw new DomainError('DUPLICATE_ID', `业务编号 ${id} 已存在`, { status: 409 })
  }

  /** 登记检测/设施证明；撤项（supersedes）同时留痕被撤用途。 */
  async recordInspection(cert) {
    const required = ['id', 'facility', 'uses', 'parcels', 'effective']
    for (const field of required) {
      if (cert[field] === undefined) throw new DomainError('INVALID_CERT', `证书缺少字段 ${field}`)
    }
    this.#assertUniqueId(cert.id)
    if (!this.landMap.facilities[cert.facility]) {
      throw new DomainError('UNKNOWN_FACILITY', `设施 ${cert.facility} 不在地块图中`, { status: 404 })
    }
    const projection = this.#project()
    assertCertificateNarrowing(projection.byFacility, cert)
    await this.store.append('inspection.recorded', cert)

    if (cert.supersedes) {
      const prior = projection.byFacility.get(cert.facility)?.find(item => item.id === cert.supersedes)
      const removedUses = prior.uses.filter(use => !cert.uses.includes(use))
      await this.store.append('inspection.withdrawn', {
        id: `${cert.id}-withdrawal`,
        facility: cert.facility,
        superseded: cert.supersedes,
        by: cert.id,
        parcels: cert.parcels,
        removedUses,
        effective: cert.effective,
      })
    }
    return cert
  }

  /** 运营方书面接管地块（按受托地块及用途、注明接管日期）。范围不可改写。 */
  async acceptParcel(doc) {
    const required = ['id', 'operator', 'parcel', 'uses', 'acceptOn']
    for (const field of required) {
      if (doc[field] === undefined) throw new DomainError('INVALID_ACCEPTANCE', `地块接受文件缺少字段 ${field}`)
    }
    this.#assertUniqueId(doc.id)
    const parcel = this.landMap.parcels[doc.parcel]
    if (!parcel) throw new DomainError('UNKNOWN_PARCEL', `地块 ${doc.parcel} 不存在`, { status: 404 })
    if (doc.operator !== parcel.future) {
      throw new DomainError('OPERATOR_MISMATCH', `${doc.parcel} 的受托运营方应为 ${parcel.future}`)
    }
    for (const use of doc.uses) {
      if (!parcel.uses.includes(use)) throw new DomainError('USE_NOT_REGISTERED', `${doc.parcel} 未登记用途 ${use}`)
    }
    await this.store.append('operator.parcel-accepted', doc)
    return doc
  }

  /** 运营方书面承接共用设施某用途的管护时段。 */
  async acceptMaintenance(doc) {
    const required = ['id', 'operator', 'facility', 'uses', 'maintenanceHours']
    for (const field of required) {
      if (doc[field] === undefined) throw new DomainError('INVALID_ACCEPTANCE', `管护接受文件缺少字段 ${field}`)
    }
    this.#assertUniqueId(doc.id)
    if (!this.landMap.facilities[doc.facility]) {
      throw new DomainError('UNKNOWN_FACILITY', `设施 ${doc.facility} 不存在`, { status: 404 })
    }
    const [start, end] = doc.maintenanceHours
    if (!start || !end || start >= end) {
      throw new DomainError('INVALID_WINDOW', '管护时段须为 [起, 止] 且起早于止')
    }
    await this.store.append('operator.maintenance-accepted', doc)
    return doc
  }

  /** 分批申报验收：同一份证明可覆盖多行，每行单独核验日期/边界/用途。 */
  async submitDeclaration(input) {
    this.#assertUniqueId(input.id)
    const projection = this.#project()
    const verified = verifyDeclaration(this.landMap, projection.byFacility, input)
    await this.store.append('declaration.submitted', verified)
    return verified
  }

  /** 项目办评审：确认范围小于验收范围时拆分可签/待核/不合格。 */
  async reviewDeclaration({ id, asOf = this.clock() }) {
    const projection = this.#project()
    const declaration = projection.declarations.get(id)
    if (!declaration) throw new DomainError('UNKNOWN_DECLARATION', `申报 ${id} 不存在`, { status: 404 })
    const result = reviewDeclaration({
      declaration,
      parcelAcceptances: projection.parcelAcceptances,
      asOf,
    })
    await this.store.append('declaration.reviewed', result)
    return result
  }

  /** 项目办处理待核缺项（补齐确认或退回），处理后该待核项关闭。 */
  async resolvePending({ declarationId, parcel, use, resolution, note, on = this.clock() }) {
    if (!['completed', 'rejected'].includes(resolution)) {
      throw new DomainError('INVALID_RESOLUTION', 'resolution 只能是 completed 或 rejected')
    }
    const projection = this.#project()
    if (!projection.declarations.has(declarationId)) {
      throw new DomainError('UNKNOWN_DECLARATION', `申报 ${declarationId} 不存在`, { status: 404 })
    }
    const data = {
      id: `R-${declarationId}-${parcel}-${use}`,
      declarationId, parcel, use, resolution, note: note ?? null, on,
    }
    const already = this.store.all().some(event => event.type === 'declaration.pending-resolved' && event.data.id === data.id)
    if (already) throw new DomainError('DUPLICATE_ID', `待核项 ${data.id} 已处理`, { status: 409 })
    await this.store.append('declaration.pending-resolved', data)
    return data
  }

  /**
   * 向担保机构发函申请释放。受理只产生 unknown；未确认前不得重复申请同一余额。
   */
  async requestRelease({ id, ref, use, fen, asOf = this.clock() }) {
    this.#assertUniqueId(id)
    const projection = this.#project()
    const status = this.#status(projection, asOf)
    assertReleaseRequestable(status, ref, use, fen)
    let effect = 'unknown'
    let partnerResponse = null
    if (this.partner) {
      partnerResponse = await this.partner.requestRelease({ ref: id, obligation: ref, fen })
      effect = partnerResponse.effect ?? 'unknown'
    }
    const record = {
      id, ref, use: use ?? null, fen, requestedOn: asOf,
      effect, partnerResponse,
    }
    await this.store.append('guarantee.release-requested', record)
    return record
  }

  /** 单独核对担保机构是否已生效；unknown 保持未决，stopped 可重新申请。 */
  async syncRelease({ id }) {
    if (!this.partner) throw new DomainError('NO_PARTNER', '未配置对接方，无法核对生效情况')
    const projection = this.#project()
    const record = projection.releases.get(id)
    if (!record) throw new DomainError('UNKNOWN_RELEASE', `释放申请 ${id} 不存在`, { status: 404 })
    const response = await this.partner.fetchEffect({ ref: id })
    if (!['unknown', 'applied', 'stopped'].includes(response.effect)) {
      throw new DomainError('UNKNOWN_EFFECT', `对接方回执效果 ${response.effect} 无法识别`)
    }
    const synced = { id, effect: response.effect, response, syncedOn: this.clock() }
    await this.store.append('guarantee.release-synced', synced)
    return synced
  }

  #status(projection, asOf) {
    return guaranteeStatus({
      landMap: this.landMap,
      bond: this.bond,
      byFacility: projection.byFacility,
      parcelAcceptances: projection.parcelAcceptances,
      maintenanceAcceptances: projection.maintenanceAcceptances,
      reviews: projection.reviews,
      releases: projection.releases,
      withdrawals: projection.withdrawals,
      pendingResolutions: projection.pendingResolutions,
      asOf,
    })
  }

  // ---------- 查询 ----------

  guaranteeStatus(asOf = this.clock()) {
    return this.#status(this.#project(), asOf)
  }

  maintenanceVoucher(asOf = this.clock()) {
    const { maintenanceAcceptances } = projectAcceptances(this.store.all())
    return maintenanceVoucher({ landMap: this.landMap, maintenanceAcceptances, asOf })
  }

  confirmationSheet(asOf = this.clock()) {
    const projection = this.#project()
    return confirmationSheet({
      parcelAcceptances: projection.parcelAcceptances,
      maintenanceAcceptances: projection.maintenanceAcceptances,
      byFacility: projection.byFacility,
      landMap: this.landMap,
      asOf,
    })
  }

  /** 需要补充担保才能恢复的地块/用途，与被阻断的新增激活。 */
  topUps(asOf = this.clock()) {
    const projection = this.#project()
    const status = this.#status(projection, asOf)
    return topUpAndBlocked(status, projection.withdrawals)
  }

  declaration(id) {
    const { declarations, reviews } = projectDeclarations(this.store.all())
    const declaration = declarations.get(id)
    if (!declaration) throw new DomainError('UNKNOWN_DECLARATION', `申报 ${id} 不存在`, { status: 404 })
    return { declaration, reviews: reviews.filter(review => review.declarationId === id) }
  }

  /** 地块档案：一处查清纸面手续、接管方、证书与担保分项。 */
  dossier(parcelId, asOf = this.clock()) {
    const parcel = this.landMap.parcels[parcelId]
    if (!parcel) throw new DomainError('UNKNOWN_PARCEL', `地块 ${parcelId} 不存在`, { status: 404 })
    const projection = this.#project()
    const relatedDeclarationIds = new Set()
    for (const declaration of projection.declarations.values()) {
      if (declaration.lines.some(line => line.parcel === parcelId)) relatedDeclarationIds.add(declaration.id)
    }
    const events = projection.events.filter(event => {
      const data = event.data
      if (data.parcel === parcelId) return true
      if (Array.isArray(data.parcels) && data.parcels.includes(parcelId)) return true
      if (relatedDeclarationIds.has(data.declarationId) || relatedDeclarationIds.has(data.id)) return true
      return false
    }).map(event => ({ seq: event.seq, at: event.at, type: event.type, data: event.data }))

    const takeovers = projection.parcelAcceptances.filter(item => item.parcel === parcelId)
    const certification = parcel.uses.map(use => ({
      use,
      facilities: parcel.facilities.map(facility => ({
        facility,
        ...certificateAt(projection.byFacility, { facility, use, parcel: parcelId, date: asOf }),
      })),
    }))
    const obligations = this.bond.obligations
      .filter(item => item.parcel === parcelId || (item.parcels && item.parcels.includes(parcelId)))
      .map(item => item.ref)
    const status = this.#status(projection, asOf)
    return {
      parcel: parcelId,
      asOf,
      profile: parcel,
      takeovers,
      certification,
      obligationRefs: obligations,
      obligations: status.obligations.filter(item => obligations.includes(item.ref)),
      events,
    }
  }

  auditLog() {
    return this.store.all().map(({ seq, at, type, data }) => ({ seq, at, type, data }))
  }
}

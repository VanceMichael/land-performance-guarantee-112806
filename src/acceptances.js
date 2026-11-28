// 运营方书面接受（只追加、不可改写）。
// 两类：地块接管（parcel + uses + acceptOn）与设施管护承接（facility + uses + 时段）。
// 管护文件未注明 acceptOn 时，以文件登记日 receivedOn 作为生效起点；
// 地块接管必须注明接管日期。检测撤项不影响这里的书面范围，本模块不提供修改入口。
import { dateOnOrBefore, mergeWindows, clipWindows, subtractWindows, windowLengthMinutes, toHHMM } from './time.js'

/** 重放运营接受事件。 */
export function projectAcceptances(events) {
  const parcelAcceptances = []
  const maintenanceAcceptances = []
  for (const event of events) {
    if (event.type === 'operator.parcel-accepted') parcelAcceptances.push(event.data)
    if (event.type === 'operator.maintenance-accepted') {
      maintenanceAcceptances.push({
        ...event.data,
        acceptOn: event.data.acceptOn ?? event.data.receivedOn ?? null,
      })
    }
  }
  return { parcelAcceptances, maintenanceAcceptances }
}

/**
 * 某地块/用途在 asOf 当日是否已被书面接管，以及接管方与接管日期。
 */
export function parcelTakeover(parcelAcceptances, { parcel, use, asOf }) {
  const hits = parcelAcceptances
    .filter(item => item.parcel === parcel && item.uses.includes(use))
    .filter(item => item.acceptOn === undefined || item.acceptOn === null || dateOnOrBefore(item.acceptOn, asOf))
    .sort((a, b) => (b.acceptOn ?? '').localeCompare(a.acceptOn ?? ''))
  return hits[0] ?? null
}

/**
 * 计算某设施某用途在 asOf 当日的管护覆盖。
 * 两家可分担同一用途、可有时段重叠；覆盖按并集计，重叠不重复计时。
 * acceptOn 未注明的，视为自文件收到之日起持续有效（无起始日限制）。
 *
 * @returns {{union: Array, contributors: Array, requiredMinutes: number, coveredMinutes: number}}
 */
export function coverageAt(maintenanceAcceptances, facility, use, requiredHours, asOf) {
  const active = maintenanceAcceptances
    .filter(item => item.facility === facility && item.uses.includes(use))
    .filter(item => item.acceptOn === null || dateOnOrBefore(item.acceptOn, asOf))

  const rawWindows = active.map(item => item.maintenanceHours)
  const union = mergeWindows(rawWindows)
  const clipped = clipWindows(union, requiredHours)
  const requiredMinutes = windowLengthMinutes(requiredHours)
  const coveredMinutes = clipped.reduce((sum, window) => sum + (window[1] - window[0]), 0)

  // 每份承担单独列出其落在要求时段内的部分，重叠由 union 负责去重。
  const contributors = active.map(item => {
    const own = clipWindows(mergeWindows([item.maintenanceHours]), requiredHours)
    return {
      id: item.id,
      operator: item.operator,
      acceptOn: item.acceptOn ?? null,
      window: item.maintenanceHours,
      insideRequired: own.map(([start, end]) => [toHHMM(start), toHHMM(end)]),
    }
  })

  return { union: clipped, contributors, requiredMinutes, coveredMinutes }
}

/**
 * 仍需旧单位管护的缺口时段。
 * 邻地仍靠旧单位维护同一设施时，运营方签文不构成旧单位可停止维护的依据：
 * 缺口直接落在旧单位的业务凭单上。
 */
export function uncoveredGaps(coverage, requiredHours) {
  return subtractWindows(requiredHours, coverage.union)
}

// 时段与日期工具：业务日期统一为 YYYY-MM-DD（按设施本地时区解释），
// 管护时刻统一为 HH:MM，内部换算为当日分钟数做集合运算。

export function toMinutes(hhmm) {
  const [hour, minute] = String(hhmm).split(':').map(Number)
  return hour * 60 + minute
}

export function toHHMM(value) {
  const hour = Math.floor(value / 60)
  const minute = value % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/**
 * 合并若干时段为并集。两家分担同一用途、时段重叠时，
 * 重叠部分只计一次（不能把同一时段的两份承担算成两个时段）。
 * @param {Array<[string, string]>} windows
 * @returns {Array<[number, number]>} 分钟制并集时段
 */
export function mergeWindows(windows) {
  const sorted = windows
    .map(([start, end]) => [toMinutes(start), toMinutes(end)])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end)
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

/** 取并集时段落在要求时段内的部分 */
export function clipWindows(windows, required) {
  const reqStart = toMinutes(required[0])
  const reqEnd = toMinutes(required[1])
  return windows
    .map(([start, end]) => [Math.max(start, reqStart), Math.min(end, reqEnd)])
    .filter(([start, end]) => end > start)
}

/**
 * 要求时段减去已覆盖并集，返回仍需旧单位管护的缺口时段（HH:MM）。
 * @param {[string, string]} required 要求管护时段
 * @param {Array<[number, number]>} coveredUnion 分钟制已覆盖并集
 */
export function subtractWindows(required, coveredUnion) {
  let cursor = toMinutes(required[0])
  const end = toMinutes(required[1])
  const gaps = []
  for (const [start, coveredEnd] of coveredUnion) {
    if (coveredEnd <= cursor) continue
    if (start >= end) break
    if (start > cursor) gaps.push([cursor, Math.min(start, end)])
    cursor = Math.max(cursor, coveredEnd)
    if (cursor >= end) break
  }
  if (cursor < end) gaps.push([cursor, end])
  return gaps.map(([start, stop]) => [toHHMM(start), toHHMM(stop)])
}

export function windowLengthMinutes(window) {
  return toMinutes(window[1]) - toMinutes(window[0])
}

/** YYYY-MM-DD 字典序即可比较 */
export function dateOnOrBefore(date, reference) {
  return date <= reference
}

export function today() {
  return new Date().toISOString().slice(0, 10)
}

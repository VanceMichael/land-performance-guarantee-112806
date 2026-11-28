import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeWindows, subtractWindows, toMinutes } from '../src/time.js'
import { buildOffice } from './helpers.js'

test('重叠时段按并集覆盖，同一时段两份承担不算两个时段', () => {
  // OP7 09:00-18:30 与 OP11 18:00-21:00 在 18:00-18:30 重叠 30 分钟。
  const union = mergeWindows([['09:00', '18:30'], ['18:00', '21:00']])
  assert.deepEqual(union, [[toMinutes('09:00'), toMinutes('21:00')]])
  const coveredMinutes = union.reduce((sum, [start, end]) => sum + end - start, 0)
  assert.equal(coveredMinutes, 12 * 60) // 不是 9.5h + 3h = 12.5h
})

test('缺口时段 = 要求时段减去覆盖并集', () => {
  const union = mergeWindows([['08:00', '17:00']])
  const gaps = subtractWindows(['07:00', '20:00'], union)
  assert.deepEqual(gaps, [['07:00', '08:00'], ['17:00', '20:00']])
})

test('旧单位凭单在 12-16：D3 两用途均有缺口，运营签文不解除旧单位维护', async () => {
  const { office } = await buildOffice()
  const voucher = office.maintenanceVoucher('2026-12-16')
  const d3 = voucher.facilities.find(item => item.facility === 'D3')

  const cultivation = d3.uses.find(item => item.use === 'cultivation')
  assert.equal(cultivation.oldUnitStillResponsible, true)
  // OP6 08:00-17:00 覆盖要求 07:00-20:00 的 9 小时，缺口为头尾 4 小时。
  assert.equal(cultivation.coveredMinutes, 9 * 60)
  assert.equal(cultivation.requiredMinutes, 13 * 60)
  assert.deepEqual(cultivation.oldUnitGaps, [['07:00', '08:00'], ['17:00', '20:00']])

  const storage = d3.uses.find(item => item.use === 'storage')
  assert.equal(storage.oldUnitStillResponsible, true)
  // 要求 09:00-21:00；OP7 09:00-18:30 覆盖 9.5 小时，缺口 18:30-21:00。
  assert.equal(storage.coveredMinutes, toMinutes('18:30') - toMinutes('09:00'))
  assert.deepEqual(storage.oldUnitGaps, [['18:30', '21:00']])
})

test('12-18：storage 已全覆盖；cultivation 仍有两小时缺口，旧单位不能停维护', async () => {
  const { office } = await buildOffice()
  const voucher = office.maintenanceVoucher('2026-12-18')
  const d3 = voucher.facilities.find(item => item.facility === 'D3')

  const storage = d3.uses.find(item => item.use === 'storage')
  assert.equal(storage.oldUnitStillResponsible, false)
  assert.deepEqual(storage.oldUnitGaps, [])
  // OP7 + OP11 的并集恰好 09:00-21:00。
  assert.deepEqual(storage.coveredUnion, [['09:00', '21:00']])
  assert.deepEqual(storage.contributors.map(c => c.id), ['OP7', 'OP11'])

  const cultivation = d3.uses.find(item => item.use === 'cultivation')
  // OP6(08:00-17:00) 与 OP10(15:00-19:00) 并集 08:00-19:00，仍够不到 07:00-20:00 两端。
  assert.equal(cultivation.oldUnitStillResponsible, true)
  assert.deepEqual(cultivation.oldUnitGaps, [['07:00', '08:00'], ['19:00', '20:00']])
  assert.deepEqual(cultivation.coveredUnion, [['08:00', '19:00']])
})

test('asOf 回溯：OP10/OP11 在各自 acceptOn 之前不计入覆盖', async () => {
  const { office } = await buildOffice()
  const before = office.maintenanceVoucher('2026-12-17')
  const d3 = before.facilities.find(item => item.facility === 'D3')
  const cultivation = d3.uses.find(item => item.use === 'cultivation')
  // 12-17 当天 OP10(15:00-19:00) 生效，与 OP6 并集后仍有 07:00-08:00、19:00-20:00 缺口。
  assert.deepEqual(cultivation.oldUnitGaps, [['07:00', '08:00'], ['19:00', '20:00']])
})

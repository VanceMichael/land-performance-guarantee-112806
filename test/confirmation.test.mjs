import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildOffice } from './helpers.js'

test('确认单同时反映当下允许范围与接管方当时承担的书面义务', async () => {
  const { office } = await buildOffice()
  const sheet = office.confirmationSheet('2026-12-20')

  const op5 = sheet.parcelLines.find(line => line.evidence === 'OP5')
  assert.equal(op5.operator, 'OP1')
  assert.equal(op5.parcel, 'P1')
  assert.equal(op5.acceptedOn, '2026-12-14')
  assert.deepEqual(op5.acceptedScope, { parcel: 'P1', uses: ['cultivation'] })
  // cultivation 已被 IN5 撤项：当下不允许新增，但书面承担原样保留可追溯。
  assert.equal(op5.currentlyAllowed, false)
  assert.match(op5.restriction, /不得新增激活/)

  const op8 = sheet.parcelLines.find(line => line.evidence === 'OP8')
  assert.equal(op8.currentlyAllowed, true) // P3/storage 的 IN8 仍有效

  const op11 = sheet.maintenanceLines.find(line => line.evidence === 'OP11')
  assert.deepEqual(op11.acceptedScope.maintenanceHours, ['18:00', '21:00'])
  assert.equal(op11.currentlyAllowed, true) // storage 未被撤
  const op6 = sheet.maintenanceLines.find(line => line.evidence === 'OP6')
  assert.equal(op6.currentlyAllowed, false)
})

test('确认单按 asOf 回溯：12-13 尚看不到任何接管文件', async () => {
  const { office } = await buildOffice()
  const early = office.confirmationSheet('2026-12-13')
  assert.deepEqual(early.parcelLines, [])
  assert.deepEqual(early.maintenanceLines, [])
  const later = office.confirmationSheet('2026-12-14')
  assert.ok(later.parcelLines.some(line => line.evidence === 'OP5'))
})

test('地块档案在一处汇集证书、接管、申报事件与担保分项', async () => {
  const { office } = await buildOffice()
  await office.submitDeclaration({
    id: 'DD',
    submittedOn: '2026-12-15',
    lines: [{ parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-13', uses: ['cultivation'] }],
  })
  await office.reviewDeclaration({ id: 'DD', asOf: '2026-12-15' })

  const dossier = office.dossier('P1', '2026-12-20')
  assert.deepEqual(dossier.profile.facilities, ['D3'])
  assert.equal(dossier.takeovers[0].id, 'OP5')
  const cert = dossier.certification[0].facilities[0]
  assert.equal(cert.qualified, false)
  assert.equal(cert.certificate.id, 'IN5') // 现行证书是撤项后的 IN5
  assert.deepEqual(dossier.obligationRefs, ['L1', 'L3'])
  const types = dossier.events.map(event => event.type)
  assert.ok(types.includes('operator.parcel-accepted'))
  assert.ok(types.includes('declaration.reviewed'))
  assert.ok(types.includes('inspection.withdrawn'))
})

test('审计日志只追加：撤项产生独立留痕，原始证书事件仍在', async () => {
  const { office } = await buildOffice()
  const log = office.auditLog()
  const ids = log.map(event => event.data.id)
  assert.ok(ids.includes('IN4'))
  assert.ok(ids.includes('IN5'))
  const withdrawal = log.find(event => event.type === 'inspection.withdrawn').data
  assert.equal(withdrawal.facility, 'D3')
  assert.deepEqual(withdrawal.removedUses, ['cultivation'])
  assert.equal(withdrawal.effective, '2026-12-19')
  // 序号严格递增。
  log.forEach((event, index) => assert.equal(event.seq, index + 1))
})

test('重复业务编号被拒绝，保证同一手续不会重复入账', async () => {
  const { office } = await buildOffice()
  await assert.rejects(
    office.acceptParcel({
      id: 'OP5', operator: 'OP1', parcel: 'P1', uses: ['cultivation'], acceptOn: '2026-12-14',
    }),
    error => error.code === 'DUPLICATE_ID',
  )
})

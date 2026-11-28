import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildOffice } from './helpers.js'

test('同一份证书覆盖多个申报行，各行的日期/边界/用途单独核验', async () => {
  const { office } = await buildOffice()
  const declaration = await office.submitDeclaration({
    id: 'D1',
    submittedOn: '2026-12-13',
    lines: [
      { parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-13', uses: ['cultivation'] },
      { parcel: 'P2', boundary: 'A-2', declaredOn: '2026-12-13', uses: ['storage'] },
    ],
  })
  const certs = declaration.lines.flatMap(line => line.verification.flatMap(v => v.certificates ?? []))
  assert.deepEqual([...new Set(certs)], ['IN4']) // 同一份 IN4 覆盖两行
  assert.ok(declaration.lines.every(line => line.verification.every(v => v.qualified)))

  // 早于证书生效日的申报单独判不合格，不影响另一份申报。
  const early = await office.submitDeclaration({
    id: 'D1-EARLY',
    submittedOn: '2026-12-01',
    lines: [{ parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-01', uses: ['cultivation'] }],
  })
  assert.equal(early.lines[0].verification[0].qualified, false)
  assert.match(early.lines[0].verification[0].reason, /无在该日期生效/)
})

test('评审按运营方书面范围拆成可签与待核，缺项由项目办处理', async () => {
  const { office } = await buildOffice()
  // 12-15：P1 已被 OP1 接管（OP5, acceptOn 12-14），P2 的 OP9 要 12-16 才生效。
  await office.submitDeclaration({
    id: 'D2',
    submittedOn: '2026-12-15',
    lines: [
      { parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-13', uses: ['cultivation'] },
      { parcel: 'P2', boundary: 'A-2', declaredOn: '2026-12-13', uses: ['storage'] },
    ],
  })
  const review = await office.reviewDeclaration({ id: 'D2', asOf: '2026-12-15' })
  assert.deepEqual(review.signable.map(item => item.parcel), ['P1'])
  assert.equal(review.signable[0].evidence, 'OP5')
  assert.deepEqual(review.pending.map(item => item.parcel), ['P2'])
  assert.match(review.pending[0].reason, /确认范围未覆盖/)

  // 项目办登记缺项处理，处理后待核关闭。
  await office.resolvePending({
    declarationId: 'D2', parcel: 'P2', use: 'storage',
    resolution: 'completed', note: 'OP9 已于 12-16 补签', on: '2026-12-16',
  })
  const status = office.guaranteeStatus('2026-12-16')
  const l2 = status.obligations.find(o => o.ref === 'L2')
  assert.equal(l2.uses[0].hasOpenPending, false)
})

test('检测撤项不能改写运营方书面接受范围', async () => {
  const { office } = await buildOffice()
  // IN5 撤掉 D3 的 cultivation，OP6 的书面管护与 OP5 的地块接管仍原样可查。
  const sheet = office.confirmationSheet('2026-12-20')
  const op6 = sheet.maintenanceLines.find(line => line.evidence === 'OP6')
  assert.equal(op6.use, 'cultivation')
  assert.deepEqual(op6.acceptedScope.maintenanceHours, ['08:00', '17:00'])
  assert.equal(op6.currentlyAllowed, false) // 当下允许范围另算，书面范围不动
  const op5 = sheet.parcelLines.find(line => line.evidence === 'OP5')
  assert.deepEqual(op5.acceptedScope.uses, ['cultivation'])
})

test('复查只通过一种用途：已有权利的独立地块可继续，新增依赖不合格用途不能激活', async () => {
  const { office, landMap, bond } = await buildOffice()
  // IN5（种子内，12-19 生效）后 P1 cultivation：OP5 在撤项前已接管 => 既有权利继续。
  const status = office.guaranteeStatus('2026-12-20')
  const l1 = status.obligations.find(o => o.ref === 'L1')
  assert.equal(l1.uses[0].qualified, false)
  assert.equal(l1.uses[0].grandfathered, true)
  assert.equal(l1.uses[0].state, 'rights-continue')

  // 新增一个尚未接管、依赖被撤用途的地块：不得激活。
  landMap.parcels.P9 = { owner: 'OLD', future: 'OP1', uses: ['cultivation'], facilities: ['D3'] }
  bond.obligations.push({ ref: 'L9', parcel: 'P9', uses: ['cultivation'], fen: 100000 })
  const after = office.guaranteeStatus('2026-12-20')
  const l9 = after.obligations.find(o => o.ref === 'L9')
  assert.equal(l9.uses[0].state, 'activation-blocked')
  const { blocked } = office.topUps('2026-12-20')
  assert.ok(blocked.some(item => item.parcel === 'P9' && item.use === 'cultivation'))
})

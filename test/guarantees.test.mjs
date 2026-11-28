import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildOffice, FakePartner } from './helpers.js'

/** 提交 P1/P2/P3 的申报并完成评审，使地块义务具备申请前提。 */
async function reviewedOffice(partner) {
  const { office } = await buildOffice({ partner })
  await office.submitDeclaration({
    id: 'DG',
    submittedOn: '2026-12-15',
    lines: [
      { parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-13', uses: ['cultivation'] },
      { parcel: 'P2', boundary: 'A-2', declaredOn: '2026-12-13', uses: ['storage'] },
      { parcel: 'P3', boundary: 'A-3', declaredOn: '2026-12-13', uses: ['storage'] },
    ],
  })
  await office.reviewDeclaration({ id: 'DG', asOf: '2026-12-17' })
  return office
}

test('地块义务：无评审/有待核不可释放；评审可签后按份额释放', async () => {
  const { office } = await buildOffice()
  // 未评审前 L1 缺少可签评审记录。
  await assert.rejects(
    office.requestRelease({ id: 'GR-BAD', ref: 'L1', use: 'cultivation', fen: 800000, asOf: '2026-12-16' }),
    error => error.code === 'NOT_RELEASABLE',
  )

  await office.submitDeclaration({
    id: 'DG1',
    submittedOn: '2026-12-15',
    lines: [{ parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-13', uses: ['cultivation'] }],
  })
  // 12-15 评审时 OP5 已签 => 可签。
  await office.reviewDeclaration({ id: 'DG1', asOf: '2026-12-15' })
  const record = await office.requestRelease({
    id: 'GR1', ref: 'L1', use: 'cultivation', fen: 800000, asOf: '2026-12-16',
  })
  assert.equal(record.effect, 'unknown') // 未配置对接方时只登记为未决
  const status = office.guaranteeStatus('2026-12-16')
  const l1 = status.obligations.find(o => o.ref === 'L1')
  assert.equal(l1.uses[0].state, 'release-pending-confirmation')
  assert.equal(l1.uses[0].unknownFen, 800000)
  // 未确认前不得就同一余额再次发函。
  await assert.rejects(
    office.requestRelease({ id: 'GR2', ref: 'L1', use: 'cultivation', fen: 100, asOf: '2026-12-16' }),
    error => error.code === 'NOT_RELEASABLE',
  )
})

test('对接方回执 unknown→applied：单独核对后才计入已生效份额', async () => {
  const partner = new FakePartner()
  partner.queueEffect('GR4', { effect: 'unknown' }, { effect: 'applied', fen: 800000, executedOn: '2026-12-18' })
  const office = await reviewedOffice(partner)

  const requested = await office.requestRelease({
    id: 'GR4', ref: 'L1', use: 'cultivation', fen: 800000, asOf: '2026-12-17',
  })
  assert.equal(requested.effect, 'unknown')
  assert.deepEqual(partner.requests, [{ ref: 'GR4', obligation: 'L1', fen: 800000 }])

  const first = await office.syncRelease({ id: 'GR4' })
  assert.equal(first.effect, 'unknown')
  let status = office.guaranteeStatus('2026-12-17')
  assert.equal(status.obligations.find(o => o.ref === 'L1').uses[0].state, 'release-pending-confirmation')

  const second = await office.syncRelease({ id: 'GR4' })
  assert.equal(second.effect, 'applied')
  assert.equal(second.response.executedOn, '2026-12-18')
  status = office.guaranteeStatus('2026-12-18')
  const l1 = status.obligations.find(o => o.ref === 'L1')
  assert.equal(l1.uses[0].state, 'released')
  assert.equal(l1.appliedFen, 800000)
  assert.equal(status.appliedFen, 800000)
})

test('共用义务 L3：依赖地块的各用途管护未全覆盖前不可释放，重叠接受不能当作整项转走', async () => {
  const office = await reviewedOffice()
  // 12-16：storage 缺 18:30-21:00，cultivation 缺头尾 => L3 不具备条件。
  let status = office.guaranteeStatus('2026-12-16')
  let l3 = status.obligations.find(o => o.ref === 'L3')
  assert.equal(l3.state, 'not-eligible')
  assert.ok(l3.uses.every(use => use.fullyCovered === false))

  // 12-18：storage 全覆盖（OP7+OP11 并集），cultivation 仍有 07-08、19-20 缺口。
  status = office.guaranteeStatus('2026-12-18')
  l3 = status.obligations.find(o => o.ref === 'L3')
  const storage = l3.uses.find(u => u.use === 'storage')
  const cultivation = l3.uses.find(u => u.use === 'cultivation')
  assert.equal(storage.fullyCovered, true)
  assert.equal(cultivation.fullyCovered, false)
  assert.equal(l3.state, 'not-eligible')
  await assert.rejects(
    office.requestRelease({ id: 'GR-L3', ref: 'L3', fen: 300000, asOf: '2026-12-18' }),
    error => error.code === 'NOT_RELEASABLE',
  )
})

test('发函释放后收到降级：已生效部分保留凭证并要求补担保，未生效且无法撤止的不得重新释放', async () => {
  const partner = new FakePartner()
  // GR4 已生效；GR5（L2）受理后一直 unknown，无法确认撤止。
  partner.queueEffect('GR4', { effect: 'applied', fen: 800000, executedOn: '2026-12-18' })
  partner.queueEffect('GR5', { effect: 'unknown' }, { effect: 'unknown' })
  const office = await reviewedOffice(partner)

  await office.requestRelease({ id: 'GR4', ref: 'L1', use: 'cultivation', fen: 800000, asOf: '2026-12-17' })
  await office.syncRelease({ id: 'GR4' })
  await office.requestRelease({ id: 'GR5', ref: 'L2', use: 'storage', fen: 660000, asOf: '2026-12-18' })
  await office.syncRelease({ id: 'GR5' })

  // 12-19 IN5 撤下 D3 cultivation。
  const status = office.guaranteeStatus('2026-12-20')
  const l1 = status.obligations.find(o => o.ref === 'L1')
  assert.equal(l1.uses[0].state, 'top-up-required')
  assert.equal(l1.uses[0].appliedFen, 800000) // 已生效凭证保留
  const l2 = status.obligations.find(o => o.ref === 'L2')
  assert.equal(l2.uses[0].state, 'release-pending-confirmation')
  assert.equal(l2.uses[0].unknownFen, 660000)

  const { topUps, blocked } = office.topUps('2026-12-20')
  const l1TopUp = topUps.find(item => item.ref === 'L1')
  assert.ok(l1TopUp)
  assert.equal(l1TopUp.fen, 800000)
  assert.equal(l1TopUp.since, '2026-12-19')
  const l3Block = blocked.find(item => item.ref === 'L3')
  assert.ok(l3Block, '共用义务因用途被撤进入新增阻断')

  // 未生效且无法确认撤止：不能立即当成可重新释放。
  await office.syncRelease({ id: 'GR5' }) // 仍是 unknown
  await assert.rejects(
    office.requestRelease({ id: 'GR5B', ref: 'L2', use: 'storage', fen: 660000, asOf: '2026-12-20' }),
    error => error.code === 'NOT_RELEASABLE',
  )
})

test('stopped 表示明确撤止，余额可重新申请释放', async () => {
  const partner = new FakePartner()
  partner.queueEffect('GR6', { effect: 'stopped' })
  const office = await reviewedOffice(partner)
  await office.requestRelease({ id: 'GR6', ref: 'L2', use: 'storage', fen: 660000, asOf: '2026-12-18' })
  const synced = await office.syncRelease({ id: 'GR6' })
  assert.equal(synced.effect, 'stopped')
  const status = office.guaranteeStatus('2026-12-18')
  const l2 = status.obligations.find(o => o.ref === 'L2')
  assert.equal(l2.uses[0].state, 'eligible')
  assert.equal(l2.uses[0].remainingFen, 660000)
  // 重新发函不被拦截。
  const again = await office.requestRelease({ id: 'GR7', ref: 'L2', use: 'storage', fen: 660000, asOf: '2026-12-18' })
  assert.equal(again.effect, 'unknown')
})

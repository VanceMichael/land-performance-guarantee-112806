import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { ProjectOffice } from '../src/office.js'
import { EventStore } from '../src/store.js'
import { PartnerClient } from '../src/partner-client.js'
import { createApp } from '../src/server.js'
import { readFixture } from './helpers.js'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

async function startStack() {
  const [landMap, bond, signoffs, contract] = await Promise.all([
    readFixture('land-map.json'),
    readFixture('guarantee.json'),
    readFixture('signoffs.json'),
    loadPartnerContract(),
  ])
  const partnerServer = createPartner(contract)
  const partnerBase = await listen(partnerServer)
  const partner = new PartnerClient({ baseUrl: partnerBase, bondId: bond.bond })

  const office = await new ProjectOffice({
    landMap, bond, store: new EventStore(), partner, clock: () => '2026-12-18',
  }).init()
  for (const doc of signoffs) {
    if (doc.facility && doc.effective) await office.recordInspection(doc)
    else if (doc.parcel) await office.acceptParcel(doc)
    else await office.acceptMaintenance(doc)
  }
  const appServer = createApp(office)
  const appBase = await listen(appServer)
  return {
    appBase, partnerBase, office,
    close: () => Promise.all([
      new Promise(resolve => appServer.close(resolve)),
      new Promise(resolve => partnerServer.close(resolve)),
    ]),
  }
}

async function post(base, path, body) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function get(base, path) {
  const response = await fetch(base + path)
  return { status: response.status, body: await response.json() }
}

test('HTTP 全流程：申报评审 → 发函 → 轮询生效 → 查询凭单与确认单', async t => {
  const stack = await startStack()
  t.after(stack.close)
  const base = stack.appBase

  const health = await get(base, '/health')
  assert.equal(health.status, 200)

  const submitted = await post(base, '/declarations', {
    id: 'D-HTTP',
    submittedOn: '2026-12-15',
    lines: [{ parcel: 'P1', boundary: 'A-1', declaredOn: '2026-12-13', uses: ['cultivation'] }],
  })
  assert.equal(submitted.status, 200)
  assert.equal(submitted.body.lines[0].verification[0].certificates[0], 'IN4')

  const review = await post(base, '/declarations/D-HTTP/reviews', { asOf: '2026-12-15' })
  assert.equal(review.status, 200)
  assert.deepEqual(review.body.signable.map(item => item.parcel), ['P1'])

  // 发函至模拟担保方：首条回执为 unknown。
  const requested = await post(base, '/guarantees/releases', {
    id: 'GR4', ref: 'L1', use: 'cultivation', fen: 800000, asOf: '2026-12-17',
  })
  assert.equal(requested.status, 200)
  assert.equal(requested.body.effect, 'unknown')

  const firstSync = await post(base, '/guarantees/releases/GR4/sync', {})
  assert.equal(firstSync.body.effect, 'unknown')
  const secondSync = await post(base, '/guarantees/releases/GR4/sync', {})
  assert.equal(secondSync.body.effect, 'applied')
  assert.equal(secondSync.body.response.executedOn, '2026-12-18')

  const status = (await get(base, '/guarantees/status?asOf=2026-12-18')).body
  const l1 = status.obligations.find(item => item.ref === 'L1')
  assert.equal(l1.uses[0].state, 'released')
  assert.equal(status.appliedFen, 800000)

  const voucher = (await get(base, '/vouchers/maintenance?asOf=2026-12-16')).body
  const d3 = voucher.facilities.find(item => item.facility === 'D3')
  assert.ok(d3.uses.some(use => use.oldUnitStillResponsible))

  const sheet = (await get(base, '/confirmation-sheet?asOf=2026-12-20')).body
  assert.ok(sheet.parcelLines.some(line => line.evidence === 'OP5' && line.currentlyAllowed === false))

  const dossier = (await get(base, '/parcels/P1/dossier?asOf=2026-12-20')).body
  assert.ok(dossier.events.some(event => event.type === 'inspection.withdrawn'))

  const partnerRequests = await (await fetch(stack.partnerBase + '/__simulation/requests')).json()
  assert.ok(partnerRequests.requests.some(call => call.path === '/guarantees/GB1/releases'))
})

test('HTTP 错误映射：未知资源 404、重复编号 409、不具备释放条件 400', async t => {
  const stack = await startStack()
  t.after(stack.close)
  const base = stack.appBase

  const missing = await get(base, '/parcels/NOPE/dossier')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'UNKNOWN_PARCEL')

  await post(base, '/declarations', {
    id: 'DUP',
    lines: [{ parcel: 'P1', declaredOn: '2026-12-13', uses: ['cultivation'] }],
  })
  const duplicate = await post(base, '/declarations', {
    id: 'DUP',
    lines: [{ parcel: 'P1', declaredOn: '2026-12-13', uses: ['cultivation'] }],
  })
  assert.equal(duplicate.status, 409)

  // L3 共用义务在 12-16 管护未全覆盖，拒绝释放。
  const notReleasable = await post(base, '/guarantees/releases', {
    id: 'GR-X', ref: 'L3', fen: 300000, asOf: '2026-12-16',
  })
  assert.equal(notReleasable.status, 400)
  assert.equal(notReleasable.body.code, 'NOT_RELEASABLE')
})

test('事件存储落盘后重放，状态与重启前一致', async t => {
  const { rm } = await import('node:fs/promises')
  const file = new URL('../data/tmp-events.jsonl', import.meta.url)
  await rm(file, { force: true })
  const [landMap, bond] = await Promise.all([
    readFixture('land-map.json'),
    readFixture('guarantee.json'),
  ])
  const first = await new ProjectOffice({
    landMap, bond, store: new EventStore({ file }),
  }).init()
  await first.acceptParcel({
    id: 'T1', operator: 'OP1', parcel: 'P1', uses: ['cultivation'], acceptOn: '2026-12-14',
  })
  // 全新实例从同一 JSONL 恢复。
  const second = await new ProjectOffice({
    landMap, bond, store: new EventStore({ file }),
  }).init()
  const log = second.auditLog()
  assert.ok(log.some(event => event.data.id === 'T1'))
  assert.equal(second.confirmationSheet('2026-12-14').parcelLines[0].evidence, 'T1')
  await rm(file, { force: true })
})

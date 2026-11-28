// 测试助手：从 fixtures 构建内存态项目办，可注入假对接方与固定时钟。
import { readFile } from 'node:fs/promises'
import { ProjectOffice } from '../src/office.js'
import { EventStore } from '../src/store.js'
import { seedFromFixtures } from '../src/seed.js'

export async function readFixture(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'))
}

export async function buildOffice({ partner = null, clock = () => '2026-12-31', seed = true } = {}) {
  const [landMap, bond, signoffs] = await Promise.all([
    readFixture('land-map.json'),
    readFixture('guarantee.json'),
    readFixture('signoffs.json'),
  ])
  const office = await new ProjectOffice({
    landMap, bond, store: new EventStore(), partner, clock,
  }).init()
  if (seed) await seedFromFixtures(office, signoffs)
  return { office, landMap, bond, signoffs }
}

/** 可编排回执的假担保机构。 */
export class FakePartner {
  constructor() {
    this.requests = []
    /** @type {Map<string, Array>} 每个释放编号的查询回执队列 */
    this.queues = new Map()
    this.requestEffects = new Map()
  }

  requestRelease(payload) {
    this.requests.push(payload)
    const effect = this.requestEffects.get(payload.ref) ?? 'unknown'
    return Promise.resolve({ ref: payload.ref, effect })
  }

  /** 预置某次申请受理效果 */
  setRequestEffect(ref, effect) {
    this.requestEffects.set(ref, effect)
  }

  /** 预置查询回执，按顺序弹出 */
  queueEffect(ref, ...responses) {
    this.queues.set(ref, [...(this.queues.get(ref) ?? []), ...responses])
  }

  fetchEffect({ ref }) {
    const queue = this.queues.get(ref)
    if (queue && queue.length) return Promise.resolve(queue.shift())
    return Promise.resolve({ effect: 'unknown' })
  }
}

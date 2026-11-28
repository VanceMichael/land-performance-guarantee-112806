// 项目办服务入口：装载基础资料与种子事件，按需连接担保对接方。
// 环境变量：
//   PORT         HTTP 端口（默认 4200）
//   EVENT_FILE   事件 JSONL 落盘路径（默认 data/events.jsonl，置空为纯内存）
//   PARTNER_URL  担保机构对接方地址（不配置则释放只登记不发函）
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectOffice } from './office.js'
import { EventStore } from './store.js'
import { PartnerClient } from './partner-client.js'
import { createApp } from './server.js'
import { seedFromFixtures } from './seed.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function readJson(relative) {
  return JSON.parse(await readFile(resolve(root, relative), 'utf8'))
}

const landMap = await readJson('fixtures/land-map.json')
const bond = await readJson('fixtures/guarantee.json')
const signoffs = await readJson('fixtures/signoffs.json')

const eventFile = process.env.EVENT_FILE === '' ? undefined : (process.env.EVENT_FILE ?? resolve(root, 'data/events.jsonl'))
if (eventFile) await mkdir(dirname(eventFile), { recursive: true })
const store = new EventStore({ file: eventFile })

const partner = process.env.PARTNER_URL
  ? new PartnerClient({ baseUrl: process.env.PARTNER_URL, bondId: bond.bond })
  : null

const office = await new ProjectOffice({ landMap, bond, store, partner }).init()
const seeded = await seedFromFixtures(office, signoffs)

const server = createApp(office)
const port = Number(process.env.PORT ?? 4200)
server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({
    listening: `http://127.0.0.1:${server.address().port}`,
    eventFile: eventFile ?? 'memory-only',
    partner: partner ? partner.baseUrl : 'not-configured',
    seeded,
  }))
})

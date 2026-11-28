// 只追加的事件存储。默认纯内存；传入 file 时以 JSONL 落盘，
// 重启后重放即可恢复全部纸面手续与当前状态。
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

function toPath(file) {
  return file instanceof URL ? fileURLToPath(file) : file
}

export class EventStore {
  constructor({ file } = {}) {
    this.file = file
    /** @type {Array<{seq:number, at:string, type:string, data:object}>} */
    this.events = []
  }

  async load() {
    if (!this.file) return
    const path = toPath(this.file)
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    this.events = text
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => JSON.parse(line))
  }

  async append(type, data) {
    const event = {
      seq: this.events.length + 1,
      at: new Date().toISOString(),
      type,
      data,
    }
    this.events.push(event)
    if (this.file) {
      const path = toPath(this.file)
      await mkdir(dirname(path), { recursive: true })
      await appendFile(path, JSON.stringify(event) + '\n', 'utf8')
    }
    return event
  }

  all() {
    return this.events
  }
}

// 项目办 HTTP 服务（仅标准库）。命令接口接收 JSON，查询接口支持 asOf 回溯。
import { createServer } from 'node:http'
import { DomainError } from './errors.js'

const MAX_BODY = 64 * 1024

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new DomainError('BODY_TOO_LARGE', '请求体超过 64KiB', { status: 413 })
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new DomainError('INVALID_JSON', '请求体不是合法 JSON')
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function createApp(office) {
  const routes = [
    ['GET', /^\/health$/, () => ({ ok: true })],
    ['POST', /^\/inspections$/, body => office.recordInspection(body)],
    ['POST', /^\/acceptances\/parcels$/, body => office.acceptParcel(body)],
    ['POST', /^\/acceptances\/maintenance$/, body => office.acceptMaintenance(body)],
    ['POST', /^\/declarations$/, body => office.submitDeclaration(body)],
    ['POST', /^\/declarations\/([^/]+)\/reviews$/, (body, params) => office.reviewDeclaration({ id: params[0], asOf: body.asOf })],
    ['POST', /^\/declarations\/([^/]+)\/pending\/resolve$/, (body, params) =>
      office.resolvePending({ declarationId: params[0], ...body })],
    ['POST', /^\/guarantees\/releases$/, body => office.requestRelease(body)],
    ['POST', /^\/guarantees\/releases\/([^/]+)\/sync$/, (_body, params) => office.syncRelease({ id: params[0] })],
    ['GET', /^\/guarantees\/status$/, (_body, _params, query) => office.guaranteeStatus(query.get('asOf') ?? undefined)],
    ['GET', /^\/vouchers\/maintenance$/, (_body, _params, query) => office.maintenanceVoucher(query.get('asOf') ?? undefined)],
    ['GET', /^\/confirmation-sheet$/, (_body, _params, query) => office.confirmationSheet(query.get('asOf') ?? undefined)],
    ['GET', /^\/top-ups$/, (_body, _params, query) => office.topUps(query.get('asOf') ?? undefined)],
    ['GET', /^\/declarations\/([^/]+)$/, (_body, params) => office.declaration(params[0])],
    ['GET', /^\/parcels\/([^/]+)\/dossier$/, (_body, params, query) => office.dossier(params[0], query.get('asOf') ?? undefined)],
    ['GET', /^\/events$/, () => ({ events: office.auditLog() })],
  ]

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      if (req.method !== 'GET' && req.method !== 'POST') {
        return send(res, 405, { error: '只支持 GET/POST' })
      }
      for (const [method, pattern, handler] of routes) {
        if (method !== req.method) continue
        const match = url.pathname.match(pattern)
        if (!match) continue
        const body = req.method === 'POST' ? await readJson(req) : {}
        const result = await handler(body, match.slice(1), url.searchParams)
        return send(res, 200, result)
      }
      return send(res, 404, { error: '未知接口' })
    } catch (error) {
      if (error instanceof DomainError) {
        return send(res, error.status, { error: error.message, code: error.code, details: error.details })
      }
      return send(res, 500, { error: error.message, code: 'INTERNAL' })
    }
  })
}

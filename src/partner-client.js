// 财务担保机构（对接方）客户端。
// 受理回执与实际生效是两件事：POST 只得到 unknown，须再按 ref 轮询。
// 只有 applied / stopped 是明确结果；unknown 不能当作可重新释放。
export class PartnerClient {
  constructor({ baseUrl, bondId, fetchImpl = fetch } = {}) {
    if (!baseUrl) throw new Error('PartnerClient 需要 baseUrl')
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.bondId = bondId
    this.fetch = fetchImpl
  }

  async requestRelease({ ref, obligation, fen }) {
    const response = await this.fetch(`${this.baseUrl}/guarantees/${this.bondId}/releases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref, obligation, fen }),
    })
    if (response.status !== 202) {
      const body = await response.json().catch(() => ({}))
      const error = new Error(`担保方受理失败 HTTP ${response.status}`)
      error.status = response.status
      error.body = body
      throw error
    }
    return response.json()
  }

  async fetchEffect({ ref }) {
    const response = await this.fetch(`${this.baseUrl}/guarantees/${this.bondId}/releases/${ref}`)
    if (!response.ok) {
      const error = new Error(`担保方查询失败 HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    return response.json()
  }
}

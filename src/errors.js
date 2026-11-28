// 领域错误：携带稳定 code，HTTP 层据此映射状态码。
export class DomainError extends Error {
  constructor(code, message, { status = 400, details } = {}) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.status = status
    this.details = details
  }
}

/** Error with a user-facing message and a suggested HTTP status for gateway responses. */
export class GatewayError extends Error {
  status: number
  code: string
  constructor(message: string, status = 400, code = 'invalid_request_error') {
    super(message)
    this.name = 'GatewayError'
    this.status = status
    this.code = code
  }
}
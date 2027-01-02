import Foundation

/// Records the one request and answers 200 with the case's body.
final class CloudAccountStubProtocol: URLProtocol {
  nonisolated(unsafe) static var request: URLRequest?
  nonisolated(unsafe) static var body: Data?
  nonisolated(unsafe) static var answer = Data("{}".utf8)
  /// A GET answers 404 (a deleted computer); the DELETE before it is kept apart.
  nonisolated(unsafe) static var goneOnRead = false
  nonisolated(unsafe) static var deleteRequest: URLRequest?
  nonisolated(unsafe) static var deleteBody: Data?
  /// A request with this bearer answers 401 (an expired sign-in token).
  nonisolated(unsafe) static var expiredBearer: String?
  /// Every request's Authorization header, in order.
  nonisolated(unsafe) static var bearers: [String] = []

  static func reset() {
    expiredBearer = nil
    bearers = []
    request = nil
    body = nil
    answer = Data("{}".utf8)
    goneOnRead = false
    deleteRequest = nil
    deleteBody = nil
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let body = request.httpBody ?? request.httpBodyStream.map(Self.read)
    if request.httpMethod == "DELETE" {
      Self.deleteRequest = request
      Self.deleteBody = body
    } else {
      Self.request = request
      Self.body = body
    }
    let bearer = request.value(forHTTPHeaderField: "Authorization") ?? ""
    Self.bearers.append(bearer)
    let expired = Self.expiredBearer.map { bearer == "Bearer \($0)" } ?? false
    let status = expired ? 401 : Self.goneOnRead && request.httpMethod == "GET" ? 404 : 200
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Self.answer)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}

  private static func read(_ stream: InputStream) -> Data {
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while stream.hasBytesAvailable {
      let count = stream.read(&buffer, maxLength: buffer.count)
      guard count > 0 else { break }
      data.append(buffer, count: count)
    }
    return data
  }
}

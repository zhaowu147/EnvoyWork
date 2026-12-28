// Optional, one-shot macOS acceptance client. No service imports or persistent identity.
import Foundation
import CryptoKit

typealias Object = [String: Any]
typealias Signing = Curve25519.Signing
let domain = "envoywork.discovery.116.post"

struct Failure: Error {
    let reason: String
    init(_ reason: String) { self.reason = reason }
}

func require(_ condition: Bool, _ reason: String) throws {
    if !condition { throw Failure(reason) }
}

// The only signed objects have the fixed ASCII field names in 116, integer
// versions and null or integer expiry. Never sort keyword arrays or normalize text.
func json(_ object: Object) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
}

func signingBytes(_ body: Object) throws -> Data {
    try Data((domain + "\n").utf8) + json(body)
}

func base64url(_ data: Data) -> String {
    data.base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

func decode(_ encoded: String, bytes: Int) throws -> Data {
    let value = encoded.replacingOccurrences(of: "-", with: "+")
        .replacingOccurrences(of: "_", with: "/")
    let padding = String(repeating: "=", count: (4 - value.utf8.count % 4) % 4)
    guard let data = Data(base64Encoded: value + padding),
          data.count == bytes, base64url(data) == encoded else {
        throw Failure("非规范 base64url 或长度不符")
    }
    return data
}

struct Record {
    let body: Object
    let signature: String
    var wire: Object { ["body": body, "signature": signature] }

    init(_ body: Object, signedBy key: Signing.PrivateKey) throws {
        self.body = body
        signature = try base64url(key.signature(for: signingBytes(body)))
    }

    // Extract the public key from the returned address, never from the signer.
    // Exact comparison with our one known post also checks fields, version,
    // null expiry, display-only consent and the absence of any extra fields.
    func verify(_ value: Any?) throws {
        guard let record = value as? Object, let received = record["body"] as? Object,
              let owner = received["owner"] as? String, owner.hasPrefix("ew1:"),
              let token = record["signature"] as? String else {
            throw Failure("缺少完整的签名记录")
        }
        let rawKey = try decode(String(owner.dropFirst(4)), bytes: 32)
        let key = try Signing.PublicKey(rawRepresentation: rawKey)
        let valid = try key.isValidSignature(decode(token, bytes: 64), for: signingBytes(received))
        try require(valid, "原地址验签未通过")
        try require(json(record) == json(wire), "读回的签名记录与预期版本不符")
    }

    func replacingText(_ text: String) -> Object {
        var changed = body
        changed["text"] = text
        return ["body": changed, "signature": signature]
    }
}

struct Example {
    let owner: String
    let id: String
    let first: Record
    let update: Record
    let withdrawal: Record
    var reference: Object { ["owner": owner, "id": id] }

    init() throws {
        let key = Signing.PrivateKey()
        owner = "ew1:" + base64url(key.publicKey.rawRepresentation)
        id = UUID().uuidString
        var post: Object = [
            "action": "publish", "owner": owner, "id": id, "version": 1,
            "text": "京都民宿", "keywords": ["旅館", "宿泊案内"],
            "audience": "public", "expiresAt": NSNull(), "contact": false
        ]
        first = try Record(post, signedBy: key)
        post["text"] = "大阪民宿"
        post["version"] = 2
        update = try Record(post, signedBy: key)
        withdrawal = try Record([
            "owner": owner, "id": id, "action": "withdraw", "version": 3
        ], signedBy: key)
    }

    func receipt(_ version: Int) -> Object {
        ["scope": "local", "status": version == 3 ? "withdrawn" : "stored",
         "owner": owner, "id": id, "version": version]
    }
}

// Foundation normally collapses duplicate object keys. Count members before
// and after decoding. The input is already bounded by the transport.
func memberCount(_ data: Data) throws -> Int {
    var inString = false
    var escaped = false
    var count = 0
    var depth = 0
    var previous: UInt8 = 0
    for byte in data {
        if inString {
            if escaped { escaped = false }
            else if byte == 92 { escaped = true }
            else if byte == 34 { inString = false }
            continue
        }
        switch byte {
        case 9, 10, 13, 32: continue
        case 34: inString = true
        case 58: count += 1
        case 91, 123:
            depth += 1
            try require(depth <= 8, "JSON 嵌套过深")
        case 93, 125:
            try require(previous != 44, "JSON 尾部多余逗号")
            depth -= 1
        default: break
        }
        previous = byte
    }
    return count
}

func parse(_ data: Data) throws -> Object {
    guard String(data: data, encoding: .utf8) != nil, !data.contains(0) else {
        throw Failure("响应不是 UTF-8 JSON")
    }
    let members = try memberCount(data)
    guard let object = try JSONSerialization.jsonObject(with: data) as? Object,
          try memberCount(json(object)) == members else {
        throw Failure("响应不是唯一键的 JSON 对象")
    }
    return object
}

func success(_ data: Data) throws -> Object {
    let object = try parse(data)
    try require(object["scope"] as? String == "local" && object["error"] == nil, "缺少本目录成功响应")
    return object
}

func checkReceipt(_ actual: Object, _ expected: Object) throws {
    try require(json(actual) == json(expected), "回执不匹配")
}

enum Route: String {
    case guide = "/agent/v1/SKILL.md"
    case manifest = "/.well-known/envoywork.json"
    case submit = "/v1/submit"
    case search = "/v1/search"
    case read = "/v1/read"
}

func loopback(_ input: String) throws -> String {
    let prefix = "http://127.0.0.1:"
    guard input.hasPrefix(prefix), let port = UInt16(input.dropFirst(prefix.count)),
          port >= 1024, input == prefix + String(port) else {
        throw Failure("仅接受带显式临时端口的 http://127.0.0.1 回环根源")
    }
    return prefix + String(port)
}

final class DirectOnly: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didReceive challenge: URLAuthenticationChallenge)
        async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        (.cancelAuthenticationChallenge, nil)
    }
}

@MainActor
final class Client {
    private let origin: String
    private let session: URLSession
    private let delegate = DirectOnly()
    private(set) var count = 0

    init(_ input: String) throws {
        origin = try loopback(input)
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.connectionProxyDictionary = [
            "HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0,
            "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0
        ]
        config.timeoutIntervalForRequest = 5
        config.timeoutIntervalForResource = 5
        session = URLSession(configuration: config)
    }

    func close() { session.invalidateAndCancel() }

    private func request(_ route: Route, _ input: Object? = nil, status: Int = 200) async throws -> Data {
        count += 1
        guard count <= 24, let url = URL(string: origin + route.rawValue) else {
            throw Failure("请求超限或路径无效")
        }
        var request = URLRequest(url: url)
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        request.setValue("EnvoyWork-116-Interop", forHTTPHeaderField: "User-Agent")
        if let input {
            let payload = try json(input)
            try require(payload.count <= 16 * 1024, "请求体超限")
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = payload
        }

        let (stream, response) = try await session.bytes(for: request, delegate: delegate)
        defer { stream.task.cancel() }
        guard let http = response as? HTTPURLResponse, http.url == url else {
            throw Failure("响应来源不符")
        }
        try require(http.statusCode == status, "\(route) 预期 HTTP \(status)，收到 \(http.statusCode)")
        let accepted = route == .guide ? ["text/markdown", "text/plain"] : ["application/json"]
        try require(accepted.contains(http.mimeType ?? ""), "\(route) 响应类型不符")
        let cap = 256 * 1024
        try require(http.expectedContentLength <= cap, "响应超限")
        var data = Data()
        for try await byte in stream {
            try require(data.count < cap, "响应超限")
            data.append(byte)
        }
        return data
    }

    private func action(_ route: Route, _ input: Object? = nil) async throws -> Object {
        try success(await request(route, input))
    }

    func checkProtocol() async throws {
        let guide = try await request(.guide)
        let info = try await action(.manifest)
        guard let text = String(data: guide, encoding: .utf8), text.contains(domain),
              info["network"] as? String == "EnvoyWork", info["version"] as? String == "116",
              info["phase"] as? Int == 1, info["node"] as? String == origin,
              let expiry = info["expiresAt"] as? Int64, expiry > Int64(Date().timeIntervalSince1970 * 1000),
              let capabilities = info["capabilities"] as? [String],
              let endpoints = info["endpoints"] as? [String: String] else {
            throw Failure("协议说明或节点信息不符")
        }
        for route in [Route.search, .read, .submit] {
            let name = String(describing: route)
            let url = origin + route.rawValue
            try require(capabilities.contains(name) && endpoints[name] == url && text.contains(url),
                        "说明与节点能力不一致")
        }
    }

    func rejection(_ route: Route, _ input: Object, code: String) async throws {
        let error = try parse(await request(route, input, status: 400))
        try require(json(error) == json(["error": code]), "请求未按预期被拒绝")
    }

    func submit(_ record: Record, expecting receipt: Object) async throws {
        let result = try await action(.submit, record.wire)
        try checkReceipt(result, receipt)
    }

    func search(_ terms: [String], expecting expected: Record?) async throws {
        let result = try await action(.search, ["terms": terms, "limit": 2])
        guard result.count == 3, let records = result["records"] as? [Object], result["cursor"] is NSNull,
              records.count == (expected == nil ? 0 : 1) else {
            throw Failure("搜索结果数量不符或不是完整一页")
        }
        if let expected { try expected.verify(records.first) }
    }

    func read(_ reference: Object, _ status: String, expecting expected: Record?) async throws {
        let result = try await action(.read, reference)
        try require(result.count == 3 && result["status"] as? String == status, "读回状态不符")
        if let expected {
            try expected.verify(result["record"])
        } else {
            try require(result["record"] is NSNull, "不存在的编号应返回空记录")
        }
    }
}

func mustFail(_ example: String, _ check: () throws -> Void) throws {
    do { try check() }
    catch { return }
    throw Failure("反例未被拒绝 · \(example)")
}

func offline() throws {
    // Exercise both URL-safe substitutions and non-zero unused padding bits.
    let probe = Data([0xfb, 0xff])
    try require(base64url(probe) == "-_8", "base64url 字节向量不符")
    try require(decode("-_8", bytes: 2) == probe, "base64url 解码不符")
    try mustFail("非规范尾位") { _ = try decode("-_9", bytes: 2) }

    // Literal wire vectors are independent of the encoder. Interpolate only
    // a fresh public identifier and Unicode scalars invisible in source.
    let key = Signing.PrivateKey()
    let owner = "ew1:" + base64url(key.publicKey.rawRepresentation)
    let original: Object = [
        "id": "v_1", "owner": owner, "action": "publish", "version": 1,
        "keywords": ["z", "a"], "audience": "public", "contact": false,
        "text": " 京都/民宿\u{2028}e\u{301}🏠\u{b}\n\"\\ ", "expiresAt": 9007199254740991
    ]
    let withdrawal: Object = ["owner": owner, "action": "withdraw", "version": 2, "id": "v_1"]
    let postBytes = #"{"action":"publish","audience":"public","contact":false,"expiresAt":9007199254740991,"id":"v_1","keywords":["z","a"],"owner":"\#(owner)","text":" 京都/民宿\#("\u{2028}")e\#("\u{301}")🏠\u000b\n\"\\ ","version":1}"#
    let endBytes = #"{"action":"withdraw","id":"v_1","owner":"\#(owner)","version":2}"#
    for (body, literal) in [(original, postBytes), (withdrawal, endBytes)] {
        let bytes = Data(("envoywork.discovery.116.post\n" + literal).utf8)
        try require(signingBytes(body) == bytes, "规范字节向量不符")
        let record = try Record(body, signedBy: key)
        let signature = try decode(record.signature, bytes: 64)
        try require(key.publicKey.isValidSignature(signature, for: bytes), "手写字节向量验签失败")
        try record.verify(parse(json(record.wire)))
    }

    let example = try Example()
    try example.first.verify(parse(json(example.first.wire)))
    try example.withdrawal.verify(parse(json(example.withdrawal.wire)))
    try mustFail("改字") { try example.update.verify(example.update.replacingText("大阪民宅")) }
    try mustFail("回退") { try example.update.verify(example.first.wire) }
    try mustFail("伪撤回") {
        try example.withdrawal.verify(["body": example.withdrawal.body, "signature": example.first.signature])
    }
    try mustFail("填充") { _ = try decode(example.first.signature + "=", bytes: 64) }
    try checkReceipt(success(json(example.receipt(1))), example.receipt(1))
    try mustFail("回执版本") { try checkReceipt(example.receipt(1), example.receipt(2)) }
    for input in [#"{"scope":"local","error":"UNAVAILABLE"}"#, #"{"scope":"remote"}"#,
                  #"{"scope":"remote","sc\u006fpe":"local"}"#, #"{"scope":"local",}"#] {
        try mustFail("错误响应") { _ = try success(Data(input.utf8)) }
    }

    let valid = "http://127.0.0.1:51234"
    try require(loopback(valid) == valid, "合法回环 URL 被拒绝")
    for invalid in ["http://localhost:51234", "http://127.1:51234", "http://[::1]:51234",
                    "http://127.0.0.1:0", "http://127.0.0.1:65536", "https://example.invalid",
                    valid + "@example.invalid", valid + "/path", valid + "?x", valid + "#x"] {
        try mustFail("越界地址") { _ = try loopback(invalid) }
    }
    print("PASS offline · 规范字节、临时签发、验签、错误响应与回环限制。未发 HTTP 请求。")
}

@MainActor
func exercise(_ url: String) async throws {
    let client = try Client(url)
    defer { client.close() }
    let sample = try Example()
    let kyoto = ["京都", "民宿"]
    let osaka = ["大阪", "民宿"]
    var step = "协议与写入前检查"
    do {
        try await client.checkProtocol()
        try await client.search(["民宿"], expecting: nil)
        try await client.read(sample.reference, "missing", expecting: nil)
        try await client.rejection(.search, ["terms": []], code: "INVALID_INPUT")

        step = "第 1 版提交、重试与匿名验签"
        try await client.submit(sample.first, expecting: sample.receipt(1))
        try await client.submit(sample.first, expecting: sample.receipt(1))
        try await client.search(kyoto, expecting: sample.first)
        try await client.search(["京都", "宿泊案内"], expecting: sample.first)
        try await client.read(sample.reference, "active", expecting: sample.first)

        step = "改字拒绝与原版保留"
        let changed = sample.update.replacingText("大阪民宅")
        try await client.rejection(.submit, changed, code: "INVALID_RECORD")
        try await client.read(sample.reference, "active", expecting: sample.first)

        step = "第 2 版更新、旧词消失与新版核对"
        try await client.submit(sample.update, expecting: sample.receipt(2))
        try await client.search(kyoto, expecting: nil)
        try await client.search(osaka, expecting: sample.update)
        try await client.read(sample.reference, "active", expecting: sample.update)

        step = "第 3 版撤回、重试与撤回验签"
        try await client.submit(sample.withdrawal, expecting: sample.receipt(3))
        try await client.submit(sample.withdrawal, expecting: sample.receipt(3))
        try await client.search(["民宿"], expecting: nil)
        try await client.read(sample.reference, "withdrawn", expecting: sample.withdrawal)
    } catch {
        let reason = (error as? Failure)?.reason ?? "传输、解码或验签失败，状态未确认"
        throw Failure("\(step) · 请求 \(client.count) · \(reason)")
    }
    print("PASS local · \(client.count) 次 HTTP 请求，已核对协议、发布、检索、验签、拒绝、更新、撤回及重试。")
}

do {
    let arguments = Array(CommandLine.arguments.dropFirst())
    if arguments == ["--offline"] {
        try offline()
    } else if arguments.count == 2, arguments[0] == "--fresh" {
        try await exercise(arguments[1])
    } else {
        throw Failure("用法 swift check.swift --offline 或 swift check.swift --fresh <新空库回环 URL>")
    }
} catch {
    let reason = (error as? Failure)?.reason ?? "本机检查失败"
    FileHandle.standardError.write(Data("FAIL · \(reason)\n".utf8))
    exit(1)
}

import XCTest
@testable import ADE

final class SyncEnvelopeChunkAssemblerTests: XCTestCase {
  private func base64(_ text: String) -> String {
    Data(text.utf8).base64EncodedString()
  }

  /// `JSONSerialization` writes object keys in Swift `Dictionary` iteration
  /// order, and that order is seeded per hash-table instance — two dictionaries
  /// holding identical keys can serialize them in different orders inside a
  /// single process, depending on nothing but allocation history. Encoder
  /// outputs are therefore only comparable after the one dimension the wire
  /// format does not define — key order — is normalised away. Everything else
  /// still has to match byte for byte.
  private func canonical(_ text: String) throws -> String {
    let object = try JSONSerialization.jsonObject(
      with: Data(text.utf8),
      options: [.fragmentsAllowed]
    )
    let data = try JSONSerialization.data(
      withJSONObject: object,
      options: [.sortedKeys, .fragmentsAllowed]
    )
    return String(decoding: data, as: UTF8.self)
  }

  func testRoundTripsPartsInOrder() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(chunkId: "a", index: 0, total: 3, part: base64("{\"type\":\"file_re")))
    XCTAssertNil(assembler.add(chunkId: "a", index: 1, total: 3, part: base64("sponse\",\"payload\":")))
    let result = assembler.add(chunkId: "a", index: 2, total: 3, part: base64("\"done\"}"))
    XCTAssertEqual(result, "{\"type\":\"file_response\",\"payload\":\"done\"}")
  }

  func testRoundTripsPartsOutOfOrder() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(chunkId: "b", index: 1, total: 2, part: base64("world")))
    XCTAssertEqual(assembler.add(chunkId: "b", index: 0, total: 2, part: base64("hello ")), "hello world")
  }

  func testPreservesMultiByteUnicodeSplitMidCharacter() {
    // Split the UTF-8 bytes of a multi-byte string at an arbitrary byte
    // boundary — reassembly must restore the exact original text.
    let original = "变更日志 🚀 ünïcödé"
    let bytes = Data(original.utf8)
    let cut = 7
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(chunkId: "u", index: 0, total: 2, part: bytes.prefix(cut).base64EncodedString()))
    XCTAssertEqual(assembler.add(chunkId: "u", index: 1, total: 2, part: bytes.dropFirst(cut).base64EncodedString()), original)
  }

  func testDropsChunkSetsWithInconsistentTotals() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(chunkId: "c", index: 0, total: 2, part: base64("x")))
    XCTAssertNil(assembler.add(chunkId: "c", index: 1, total: 3, part: base64("y")))
    // The mismatch dropped the buffer, so completing the original pair restarts.
    XCTAssertNil(assembler.add(chunkId: "c", index: 1, total: 2, part: base64("y")))
  }

  func testRejectsInvalidIndexesAndOversizedTotals() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(chunkId: "d", index: 2, total: 2, part: base64("x")))
    XCTAssertNil(assembler.add(chunkId: "d", index: -1, total: 2, part: base64("x")))
    XCTAssertNil(assembler.add(chunkId: "d", index: 0, total: 0, part: base64("x")))
    XCTAssertNil(assembler.add(chunkId: "d", index: 0, total: 100_000, part: base64("x")))
    XCTAssertNil(assembler.add(chunkId: "", index: 0, total: 1, part: base64("x")))
    XCTAssertNil(assembler.add(
      chunkId: String(repeating: "x", count: 129),
      index: 0,
      total: 1,
      part: base64("x")
    ))
  }

  func testDropsOversizedSinglePartAndAllowsChunkIdReuse() {
    var assembler = SyncEnvelopeChunkAssembler(maxEnvelopeBytes: 4)
    XCTAssertNil(assembler.add(chunkId: "oversized", index: 0, total: 1, part: base64("12345")))
    XCTAssertEqual(assembler.add(chunkId: "oversized", index: 0, total: 1, part: base64("ok")), "ok")
  }

  func testDropsChunkSetWhenCumulativeBytesExceedLimit() {
    var assembler = SyncEnvelopeChunkAssembler(maxEnvelopeBytes: 6)
    XCTAssertNil(assembler.add(chunkId: "bytes", index: 0, total: 2, part: base64("abc")))
    XCTAssertNil(assembler.add(chunkId: "bytes", index: 1, total: 2, part: base64("defg")))
    XCTAssertEqual(assembler.add(chunkId: "bytes", index: 0, total: 1, part: base64("fresh")), "fresh")
  }

  func testReplacingPartDoesNotDoubleCountByteBudget() {
    var assembler = SyncEnvelopeChunkAssembler(maxEnvelopeBytes: 6)
    XCTAssertNil(assembler.add(chunkId: "replace", index: 0, total: 2, part: base64("abcde")))
    XCTAssertNil(assembler.add(chunkId: "replace", index: 0, total: 2, part: base64("a")))
    XCTAssertEqual(assembler.add(chunkId: "replace", index: 1, total: 2, part: base64("bcde")), "abcde")
  }

  func testCapsAggregateBytesAcrossConcurrentChunkSets() {
    var assembler = SyncEnvelopeChunkAssembler(
      maxEnvelopeBytes: 8,
      maxBufferedBytes: 8
    )
    XCTAssertNil(assembler.add(chunkId: "one", index: 0, total: 2, part: base64("12345")))
    XCTAssertNil(assembler.add(chunkId: "two", index: 0, total: 2, part: base64("6789")))
    XCTAssertEqual(assembler.pendingCount, 1)
  }

  func testOutboundFramesStayInsideBudgetAndReassemble() throws {
    let payload = ["text": String(repeating: "0123456789abcdef", count: 8_000)]
    let legacy = try syncEncodeEnvelopeFrames(
      type: "changeset_batch",
      requestId: "chunk-round-trip",
      projectId: "project-1",
      payload: payload,
      compressionCodec: .gzip,
      compressionThresholdBytes: Int.max,
      chunkedEnvelopes: false,
      maxFrameBytes: 32 * 1024
    )
    let direct = try syncEncodeEnvelopeText(
      type: "changeset_batch",
      requestId: "chunk-round-trip",
      projectId: "project-1",
      payload: payload,
      compressionCodec: .gzip,
      compressionThresholdBytes: Int.max
    )
    XCTAssertEqual(
      try legacy.map(canonical),
      [try canonical(direct)],
      "No-capability output must remain byte-identical."
    )

    let frames = try syncEncodeEnvelopeFrames(
      type: "changeset_batch",
      requestId: "chunk-round-trip",
      projectId: "project-1",
      payload: payload,
      compressionCodec: .gzip,
      compressionThresholdBytes: Int.max,
      chunkedEnvelopes: true,
      maxFrameBytes: 32 * 1024
    )
    XCTAssertGreaterThan(frames.count, 1)
    XCTAssertTrue(frames.allSatisfy { $0.utf8.count <= 32 * 1024 })

    var assembler = SyncEnvelopeChunkAssembler()
    var reassembled: String?
    for frame in frames.reversed() {
      let decoded = try XCTUnwrap(
        syncPreprocessIncoming(frame)?.payload as? [String: Any]
      )
      reassembled = assembler.add(
        chunkId: try XCTUnwrap(decoded["chunkId"] as? String),
        index: try XCTUnwrap(decoded["index"] as? Int),
        total: try XCTUnwrap(decoded["total"] as? Int),
        part: try XCTUnwrap(decoded["part"] as? String)
      ) ?? reassembled
    }
    XCTAssertEqual(
      try canonical(try XCTUnwrap(reassembled)),
      try canonical(direct)
    )
  }

  func testCompressionAndChunkingMatrixRoundTrips() throws {
    var state: UInt32 = 0x9e3779b9
    var bytes = [UInt8](repeating: 0, count: 96 * 1024)
    for index in bytes.indices {
      state ^= state << 13
      state ^= state >> 17
      state ^= state << 5
      bytes[index] = UInt8(truncatingIfNeeded: state)
    }
    let text = Data(bytes).base64EncodedString()
    let payload = ["text": text]

    for compressed in [false, true] {
      for chunked in [false, true] {
        let frames = try syncEncodeEnvelopeFrames(
          type: "changeset_batch",
          requestId: "matrix-\(compressed)-\(chunked)",
          projectId: "project-1",
          payload: payload,
          compressionCodec: .deflate,
          compressionThresholdBytes: compressed ? 1 : Int.max,
          chunkedEnvelopes: chunked,
          maxFrameBytes: 32 * 1024
        )
        XCTAssertEqual(frames.count > 1, chunked)

        var encoded = frames[0]
        if chunked {
          var assembler = SyncEnvelopeChunkAssembler()
          var reassembled: String?
          for frame in frames.reversed() {
            let decoded = try XCTUnwrap(
              syncPreprocessIncoming(frame)?.payload as? [String: Any]
            )
            reassembled = assembler.add(
              chunkId: try XCTUnwrap(decoded["chunkId"] as? String),
              index: try XCTUnwrap(decoded["index"] as? Int),
              total: try XCTUnwrap(decoded["total"] as? Int),
              part: try XCTUnwrap(decoded["part"] as? String)
            ) ?? reassembled
          }
          encoded = try XCTUnwrap(reassembled)
        }

        let envelope = try XCTUnwrap(
          JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any]
        )
        XCTAssertEqual(envelope["compression"] as? String, compressed ? "deflate" : "none")
        let decoded = try XCTUnwrap(
          syncPreprocessIncoming(encoded)?.payload as? [String: Any]
        )
        XCTAssertEqual(decoded["text"] as? String, text)
      }
    }
  }

  func testExpiresIncompleteSetsAfterThirtySeconds() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(
      chunkId: "stale",
      index: 0,
      total: 2,
      part: Data("first".utf8).base64EncodedString(),
      now: 100
    ))
    XCTAssertEqual(assembler.pendingCount, 1)
    XCTAssertEqual(assembler.expireStale(now: 129.999), 0)
    XCTAssertEqual(assembler.pendingCount, 1)
    XCTAssertEqual(assembler.expireStale(now: 130), 1)
    XCTAssertEqual(assembler.pendingCount, 0)
  }

  func testResetClearsPartialChunks() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.add(chunkId: "e", index: 0, total: 2, part: base64("1")))
    assembler.reset()
    XCTAssertNil(assembler.add(chunkId: "e", index: 1, total: 2, part: base64("2")))
  }
  // MARK: - Binary envelope container

  private func binaryFrame(header: [String: Any], body: Data) -> Data {
    let headerJSON = try! JSONSerialization.data(withJSONObject: header)
    var frame = Data("ADE1".utf8)
    var length = UInt32(headerJSON.count).bigEndian
    withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
    frame.append(headerJSON)
    frame.append(body)
    return frame
  }

  func testDecodesBinaryContainerHeaderAndBody() {
    let frame = binaryFrame(header: ["version": 1, "type": "chat_event"], body: Data("raw-bytes".utf8))
    XCTAssertTrue(SyncBinaryFrame.isBinaryFrame(frame))
    let decoded = SyncBinaryFrame.decode(frame)
    XCTAssertEqual(decoded?.header["type"] as? String, "chat_event")
    XCTAssertEqual(decoded?.body, Data("raw-bytes".utf8))
  }

  func testTextDeliveredAsDataIsNotTreatedAsBinary() {
    // Transports do deliver text frames as data; only the magic marks a
    // binary envelope, so a JSON frame must stay on the text path.
    let json = Data("{\"version\":1,\"type\":\"chat_event\"}".utf8)
    XCTAssertFalse(SyncBinaryFrame.isBinaryFrame(json))
    XCTAssertNil(SyncBinaryFrame.decode(json))
  }

  func testRejectsTruncatedAndOversizedHeaderLengths() {
    let frame = binaryFrame(header: ["version": 1, "type": "chat_event"], body: Data("body".utf8))
    XCTAssertNil(SyncBinaryFrame.decode(frame.prefix(6)))

    var lying = frame
    var huge = UInt32(SyncBinaryFrame.maxHeaderBytes + 1).bigEndian
    withUnsafeBytes(of: &huge) { bytes in
      for (offset, byte) in bytes.enumerated() { lying[lying.startIndex + 4 + offset] = byte }
    }
    XCTAssertNil(SyncBinaryFrame.decode(lying))
  }

  func testDecodesFromASlicedDataBuffer() {
    // URLSession hands back Data slices with a non-zero startIndex; absolute
    // indexing into one is how a container decoder silently reads garbage.
    let frame = binaryFrame(header: ["version": 1, "type": "chat_event"], body: Data("sliced".utf8))
    let padded = Data([0xEE, 0xEE]) + frame
    let slice = padded.dropFirst(2)
    XCTAssertTrue(SyncBinaryFrame.isBinaryFrame(slice))
    XCTAssertEqual(SyncBinaryFrame.decode(slice)?.body, Data("sliced".utf8))
  }

  func testBinaryChunkPartsReassembleIntoData() {
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(assembler.addBinary(chunkId: "bin", index: 0, total: 2, part: Data([0x01, 0x02])))
    XCTAssertEqual(
      assembler.addBinary(chunkId: "bin", index: 1, total: 2, part: Data([0x03])),
      Data([0x01, 0x02, 0x03])
    )
  }

  // MARK: - Single-pass Codable hot wire decode parity & SQLite cache/indexes

  func testHotWireDecodeParityAcrossPlainDeflateChunkedAndOlderBrainFrames() throws {
    let decoder = JSONDecoder()

    // 1. Plain JSON changeset_batch missing batchId (older brain falls back to envelope requestId) + serverDbSiteId.
    let changesetJSON = """
      {"version":1,"type":"changeset_batch","requestId":"req-legacy-batch","payload":{"reason":"live","fromDbVersion":41,"toDbVersion":42,"serverDbSiteId":"site-abc","changes":[{"table":"lanes","pk":"010903616263","cid":"name","val":"Main","col_version":1,"db_version":42,"site_id":"b00e9b92c864a27958669c1595fcb2c3","cl":1,"seq":0}]}}
      """
    let hotChangeset = try syncPreprocessIncomingHot(changesetJSON, decoder: decoder)
    let legacyChangeset = try syncPreprocessIncoming(changesetJSON)
    XCTAssertEqual(hotChangeset?.type, legacyChangeset?.type)
    XCTAssertEqual(hotChangeset?.requestId, "req-legacy-batch")
    if case .changesetBatch(let batch, let serverDbSiteId)? = hotChangeset?.decodedHotPayload {
      XCTAssertEqual(batch.batchId, "req-legacy-batch")
      XCTAssertEqual(serverDbSiteId, "site-abc")
      XCTAssertEqual(batch.fromDbVersion, 41)
      XCTAssertEqual(batch.toDbVersion, 42)
      XCTAssertEqual(batch.changes.count, 1)
      XCTAssertEqual(batch.changes[0].table, "lanes")
    } else {
      XCTFail("expected decoded .changesetBatch hot payload")
    }

    // 2. ADE1 binary deflated roster_delta (older brain omitting optional toolUse / historyGeneration).
    let rosterPayloadData = Data("""
      {"seq":7,"patched":[{"projectId":"p1","chats":[{"id":"c1","laneId":"l1","title":"Hello","status":"running","preview":"streaming"}]}]}
      """.utf8)
    let deflated = syncDeflateZlibForTesting(rosterPayloadData)
    let binFrame = binaryFrame(
      header: [
        "version": 1,
        "type": "roster_delta",
        "compression": "deflate",
        "uncompressedBytes": rosterPayloadData.count,
      ],
      body: deflated
    )
    let hotRoster = try syncPreprocessIncomingDataHot(binFrame, decoder: decoder)
    let legacyRoster = try syncPreprocessIncomingData(binFrame)
    XCTAssertEqual(hotRoster?.type, legacyRoster?.type)
    if case .rosterDelta(let delta)? = hotRoster?.decodedHotPayload {
      XCTAssertEqual(delta.seq, 7)
      XCTAssertEqual(delta.patched?.first?.chats?.first?.id, "c1")
      XCTAssertNil(delta.patched?.first?.chats?.first?.historyGeneration)
      XCTAssertNil(delta.patched?.first?.chats?.first?.toolUse)
    } else {
      XCTFail("expected decoded .rosterDelta hot payload")
    }

    // 3. Chunked chat_subscribe frame preserves exact raw bytes & missing older-brain fields.
    let subscribeEnvelope = Data("""
      {"version":1,"type":"chat_subscribe","payload":{"sessionId":"s-1","events":[{"sessionId":"s-1","timestamp":"2026-06-01T10:00:00.000Z","sequence":1,"event":{"type":"user_message","text":"hi"}},{"sessionId":"s-1","timestamp":"2026-06-01T10:00:01.000Z","sequence":2,"event":{"type":"text","text":"hello","itemId":"m-1","turnId":"t-1"}}]}}
      """.utf8)
    let splitPoint = subscribeEnvelope.count / 2
    let part0 = binaryFrame(
      header: ["version": 1, "type": "envelope_chunk", "compression": "none", "chunkId": "chk-sub", "index": 0, "total": 2],
      body: Data(subscribeEnvelope.prefix(splitPoint))
    )
    let part1 = binaryFrame(
      header: ["version": 1, "type": "envelope_chunk", "compression": "none", "chunkId": "chk-sub", "index": 1, "total": 2],
      body: Data(subscribeEnvelope.dropFirst(splitPoint))
    )
    var assembler = SyncEnvelopeChunkAssembler()
    XCTAssertNil(try syncPreprocessIncomingHotWithChunkAssembly(binaryFrame: part0, text: "", decoder: decoder, chunkAssembler: &assembler))
    let assembled = try syncPreprocessIncomingHotWithChunkAssembly(binaryFrame: part1, text: "", decoder: decoder, chunkAssembler: &assembler)
    if case .chatSubscribe(let sub)? = assembled?.decodedHotPayload {
      XCTAssertEqual(sub.sessionId, "s-1")
      let snapshot = try XCTUnwrap(sub.snapshot)
      XCTAssertNil(snapshot.historyGeneration)
      XCTAssertEqual(snapshot.events.count, 2)
      XCTAssertFalse(snapshot.events[0].raw.isEmpty)
      XCTAssertFalse(snapshot.events[1].raw.isEmpty)
    } else {
      XCTFail("expected decoded .chatSubscribe hot payload after chunk assembly")
    }

    // 4. Out-of-range finite floats (e.g. 1e100) must never trap Int conversion on older-page decode.
    let overflowPageData = Data("""
      {"sessionId":"s-1","hasMore":false,"startOffset":1e100,"envelopeStartOffsets":[1e100],"events":[{"sessionId":"s-1","timestamp":"2026-06-01T10:00:00.000Z","seq":1e100,"event":{"type":"user_message","text":"hi"}}]}
      """.utf8)
    let overflowPage = try XCTUnwrap(chatThreadDecodeOlderPage(from: overflowPageData, requestedSessionId: "s-1", decoder: decoder))
    XCTAssertNil(overflowPage.startOffset)
    XCTAssertEqual(overflowPage.events.count, 1)
    XCTAssertNil(overflowPage.events[0].seq)
    XCTAssertNil(overflowPage.events[0].envelope.sourceOffset)

    // 5. Invalid outer JSON primitive must be rejected (not bypassed by hot scanner).
    let invalidOuterText = """
      {"version":1,"type":"roster_delta","extra":tru,"payload":{"seq":1,"patched":[]}}
      """
    XCTAssertThrowsError(try syncPreprocessIncomingHot(invalidOuterText, decoder: decoder))

    // 6. Escaped outer member names and escaped `events` key preserve requestId & raw bytes.
    let escapedFrameText = """
      {"version":1,"type":"chat_subscribe","request\\u0049d":"req-esc-1","payload":{"sessionId":"s-esc","ev\\u0065nts":[{"sessionId":"s-esc","timestamp":"2026-06-01T10:00:00.000Z","sequence":1,"event":{"type":"user_message","text":"hi"}}]}}
      """
    let escapedEnv = try XCTUnwrap(syncPreprocessIncomingHot(escapedFrameText, decoder: decoder))
    XCTAssertEqual(escapedEnv.requestId, "req-esc-1")
    if case .chatSubscribe(let sub)? = escapedEnv.decodedHotPayload {
      XCTAssertEqual(sub.snapshot?.events.count, 1)
      XCTAssertFalse(sub.snapshot?.events.first?.raw.isEmpty ?? true)
    } else {
      XCTFail("expected decoded .chatSubscribe for escaped member names")
    }

    // 7. Integral floating-point `uncompressedBytes` (e.g. `42.0`) matches legacy compressed contract.
    let compressedBody = Data("{\"seq\":9,\"patched\":[]}".utf8)
    let floatDeflated = syncDeflateZlibForTesting(compressedBody)
    let floatDeclaredText = """
      {"version":1,"type":"roster_delta","compression":"deflate","payloadEncoding":"base64","uncompressedBytes":\(compressedBody.count).0,"payload":"\(floatDeflated.base64EncodedString())"}
      """
    let hotFloatEnv = try XCTUnwrap(syncPreprocessIncomingHot(floatDeclaredText, decoder: decoder))
    let legacyFloatEnv = try XCTUnwrap(syncPreprocessIncoming(floatDeclaredText))
    XCTAssertEqual(hotFloatEnv.type, legacyFloatEnv.type)
    if case .rosterDelta(let delta)? = hotFloatEnv.decodedHotPayload {
      XCTAssertEqual(delta.seq, 9)
    } else {
      XCTFail("expected decoded .rosterDelta for integral float uncompressedBytes")
    }
  }

  func testDatabaseSchemaCachePreparedStatementsAndCompositeIndexes() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-db-perf-parity-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let db = DatabaseService(baseURL: dir)
    defer { db.close() }
    XCTAssertNil(db.initializationError)

    // Verify both additive non-unique composite indexes exist and are chosen by SQLite.
    let sessionsPlan = db.queryExplainPlanDetailsForTesting(
      "SELECT id FROM terminal_sessions WHERE lane_id = 'lane-1' AND archived_at IS NULL ORDER BY started_at DESC"
    )
    XCTAssertTrue(
      sessionsPlan.contains { $0.contains("idx_terminal_sessions_lane_archived_started") },
      "expected idx_terminal_sessions_lane_archived_started in plan: \(sessionsPlan)"
    )

    let changesPlan = db.queryExplainPlanDetailsForTesting(
      "SELECT db_version FROM crsql_changes WHERE site_id = X'00' AND db_version > 0 ORDER BY db_version"
    )
    XCTAssertTrue(
      changesPlan.contains { $0.contains("idx_crsql_changes_site_version") },
      "expected idx_crsql_changes_site_version in plan: \(changesPlan)"
    )

    // Exercise prepared statement cache reuse + single-pass resume_metadata_json/spawn_lineage decode + PR queries.
    try db.executeSqlForTesting("""
      INSERT INTO projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      VALUES ('proj-1', '/tmp/proj-1', 'Perf Project', 'main', '2026-06-01T10:00:00Z', '2026-06-01T10:00:00Z');
      INSERT INTO lanes (id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
      VALUES ('lane-1', 'proj-1', 'Primary', 'worktree', 'main', 'main', '/tmp/proj-1', 'active', '2026-06-01T10:00:00Z');
      INSERT INTO terminal_sessions (id, lane_id, title, tool_type, started_at, transcript_path, status, resume_metadata_json)
      VALUES (
        'sess-1',
        'lane-1',
        'Perf test',
        'claude-chat',
        '2026-06-01T10:01:00Z',
        '/tmp/proj-1/sess-1.log',
        'running',
        '{"spawnKind":"subagent","orchestrationParentSessionId":"parent-1"}'
      );
      """)
    let firstSessions = db.fetchSessions()
    let secondSessions = db.fetchSessions()
    XCTAssertEqual(firstSessions.count, 1)
    XCTAssertEqual(firstSessions, secondSessions)
    XCTAssertEqual(firstSessions.first?.spawnKind, .subagent)
    XCTAssertEqual(firstSessions.first?.orchestrationParentSessionId, "parent-1")
    XCTAssertEqual(db.fetchPullRequestListItems(forLane: "lane-1").count, 0)
    XCTAssertEqual(db.fetchPullRequestListItems().count, 0)
  }
}

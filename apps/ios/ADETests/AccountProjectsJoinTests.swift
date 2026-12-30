import XCTest
@testable import ADE

/// The account project list on the phone: how a list answer changes what the
/// phone holds, and how the Hub's machine cards match account projects. Both
/// are cross-machine contracts: a wrong merge shows a removed project again or
/// drops a live one, and a wrong join shows one repository as two cards or
/// hides a project that a machine still shows.
final class AccountProjectsJoinTests: XCTestCase {

  #if DEBUG
  @MainActor
  func testMcpProjectAccountSurvivesStaleEditsAndRemovalWithoutSubstitution() async throws {
    let storeProject = project("a", name: "storefront")
    let other = project("b", name: "marketing")
    let work = try XCTUnwrap(McpRegistryServerItem(json: [
      "name": "sentry", "url": "https://mcp.sentry.dev/mcp", "transport": "http",
      "connectionId": "id-work", "enabled": true,
    ]))
    let personal = try XCTUnwrap(McpRegistryServerItem(json: [
      "name": "sentry-personal", "url": "https://mcp.sentry.dev/mcp", "transport": "http",
      "connectionId": "id-personal", "enabled": true, "headerNames": ["Authorization"],
      "projects": ["mode": "only", "projects": [storeProject.repoKey]],
    ]))
    let client = PreviewMcpRegistryClient(servers: [work], vaultKeys: [])
    let store = McpRegistryStore(client: client)
    let before = try await store.projectSettings(for: storeProject)
    let error = await store.saveServer(
      personal, secrets: [McpSecretDraft(field: .header, name: "Authorization", value: "personal-example")],
      editing: nil, replacingIn: storeProject, confirmedAccounts: [work], reviewedProject: before
    )
    XCTAssertNil(error)
    XCTAssertTrue(store.hasSavedAuthHeader(for: personal))
    let keys = try await client.listSecretVaultKeys(fence: client.currentAccountFence())
    XCTAssertEqual(keys, ["mcp/_id-personal/header/Authorization"])
    let conflict = await store.saveProjectAccess(.defaultAccess, for: storeProject, original: before)
    XCTAssertNotNil(conflict)

    let saved = try await store.projectSettings(for: storeProject)
    XCTAssertTrue(saved.access.allowsConnection(personal, projectKeys: storeProject.mcpScopeKeys))
    XCTAssertFalse(saved.access.allowsConnection(work, projectKeys: storeProject.mcpScopeKeys))
    let unaffected = try await store.projectSettings(for: other)
    XCTAssertTrue(unaffected.access.allowsConnection(work, projectKeys: other.mcpScopeKeys))
    XCTAssertFalse(unaffected.access.allowsConnection(personal, projectKeys: other.mcpScopeKeys))

    // Another computer removes and recreates the account with its old tool name.
    var replacement = personal
    replacement.connectionId = "id-replacement"
    XCTAssertFalse(store.hasSavedAuthHeader(for: replacement))
    let current = try await client.readSettings(fence: client.currentAccountFence())
    try await client.writeSettings(servers: [work, replacement], pin: nil,
                                   expected: current.comparedRows(), fence: client.currentAccountFence())
    let after = try await store.projectSettings(for: storeProject)
    XCTAssertFalse(after.access.allowsConnection(work, projectKeys: storeProject.mcpScopeKeys))
    XCTAssertFalse(after.access.allowsConnection(replacement, projectKeys: storeProject.mcpScopeKeys))

    // Old editors cannot update the sign-in that took over the same name.
    var paused = personal
    paused.enabled = false
    let stale = await store.saveServer(paused, secrets: [], editing: personal)
    XCTAssertNotNil(stale)
    XCTAssertEqual(store.server(named: personal.name), replacement)
    client.accountFence = "next-account"
    let switched = await store.removeServer(work)
    XCTAssertFalse(switched)
    let unchanged = try await client.readSettings(fence: client.currentAccountFence())
    XCTAssertEqual(unchanged.servers, [work, replacement])
    XCTAssertEqual(unchanged.project(storeProject).access, after.access)
  }
  @MainActor
  func testMcpDestinationChangeRetriesOnlyTheOldAccountsSignInCleanup() async throws {
    let original = try XCTUnwrap(McpRegistryServerItem(json: [
      "name": "errors", "url": "https://old.example/mcp", "transport": "http",
      "connectionId": "original", "enabled": true,
    ]))
    let token = McpRegistryServerItem.oauthTokenKey(server: original.vaultSlot)
    let marker = McpRegistryServerItem.oauthRequiredKey(server: original.vaultSlot)
    let unrelated = McpRegistryServerItem.oauthTokenKey(server: "another")
    let client = PreviewMcpRegistryClient(servers: [original], vaultKeys: [token, marker, unrelated])
    let store = McpRegistryStore(client: client)
    var moved = original
    moved.url = "https://new.example/mcp"
    client.failNextVaultDelete = true
    let error = await store.saveServer(moved, secrets: [], editing: original)
    XCTAssertNil(error)
    XCTAssertEqual(store.retryCredentialsFor?.url, moved.url)
    await store.retryCredentialUpdate()
    let keys = try await client.listSecretVaultKeys(fence: client.currentAccountFence())
    XCTAssertEqual(keys, [unrelated])
    XCTAssertNil(store.retryCredentialsFor)
  }

  @MainActor
  func testMcpDestinationAndSecretEditStagesNewSlotAndPreservesProjectAssociation() async throws {
    let storeProject = project("a", name: "storefront")
    let legacy = try XCTUnwrap(McpRegistryServerItem(json: [
      "name": "errors", "url": "https://old.example/mcp", "transport": "http",
      "headerNames": ["Authorization", "X-Team"], "enabled": true,
      "where": ["mode": "only", "machines": ["mac_studio", "macbook_pro"]],
    ]))
    let oldAuthKey = McpRegistryServerItem.vaultSecretKey(server: legacy.vaultSlot, field: .header, name: "Authorization")
    let oldTeamKey = McpRegistryServerItem.vaultSecretKey(server: legacy.vaultSlot, field: .header, name: "X-Team")
    let oldOAuthKey = McpRegistryServerItem.oauthTokenKey(server: legacy.vaultSlot)
    let accessRow = try XCTUnwrap(storeProject.mcpAccessRow)
    let client = PreviewMcpRegistryClient(
      servers: [legacy],
      vaultKeys: [oldOAuthKey],
      projectAccess: [accessRow: McpProjectAccess(mode: .only, selections: [legacy.serviceKey: [legacy.projectSelectionId]])],
      vaultValues: [oldAuthKey: "old-auth", oldTeamKey: "old-team"]
    )
    let store = McpRegistryStore(client: client)

    // Mixing saved + new fields on a destination change is rejected without touching the vault.
    var moved = legacy
    moved.url = "https://new.example/mcp"
    moved.whereScope = IntegrationWhereScope(whereMode: .only, machines: ["macbook_pro", "windows_pc"])
    let mixedErr = await store.saveServer(
      moved,
      secrets: [McpSecretDraft(field: .header, name: "Authorization", value: "new-auth")],
      editing: legacy
    )
    XCTAssertNotNil(mixedErr)
    XCTAssertEqual(client.storedVaultValues, [oldAuthKey: "old-auth", oldTeamKey: "old-team"])

    // A refused commit narrows the old slot to the intersection, cleans only the new slot, and leaves old values intact.
    client.changeRevisionBeforeWrite = true
    let refusedErr = await store.saveServer(
      moved,
      secrets: [
        McpSecretDraft(field: .header, name: "Authorization", value: "new-auth"),
        McpSecretDraft(field: .header, name: "X-Team", value: "new-team"),
      ],
      editing: legacy
    )
    XCTAssertNotNil(refusedErr)
    let keysAfterRefusal = try await client.listSecretVaultKeys(fence: client.currentAccountFence())
    XCTAssertEqual(keysAfterRefusal, [oldAuthKey, oldTeamKey, oldOAuthKey])
    XCTAssertEqual(client.storedVaultValues, [oldAuthKey: "old-auth", oldTeamKey: "old-team"])
    XCTAssertEqual(client.storedVaultWhere[oldAuthKey], IntegrationWhereScope(whereMode: .only, machines: ["macbook_pro"]))

    // Accepted edit stages under a fresh UUID slot, preserves legacy projectAccountId, cleans old slot & widens new without deleting new OAuth.
    client.failNextVaultDelete = true
    let acceptedErr = await store.saveServer(
      moved,
      secrets: [
        McpSecretDraft(field: .header, name: "Authorization", value: "new-auth"),
        McpSecretDraft(field: .header, name: "X-Team", value: "new-team"),
      ],
      editing: legacy
    )
    XCTAssertNil(acceptedErr)
    let updated = try XCTUnwrap(store.server(named: legacy.name))
    XCTAssertNotNil(updated.connectionId)
    XCTAssertNotEqual(updated.vaultSlot, legacy.vaultSlot)
    XCTAssertEqual(updated.projectAccountId, "legacy:errors")
    XCTAssertEqual(updated.projectSelectionId, "legacy:errors")
    XCTAssertEqual(McpRegistryServerItem(json: updated.json), updated)
    var spoofedJson = updated.json
    spoofedJson["projectAccountId"] = "legacy:other"
    XCTAssertNil(McpRegistryServerItem(json: spoofedJson)?.projectAccountId)

    let snapshot = try await store.projectSettings(for: storeProject)
    XCTAssertTrue(snapshot.access.allowsConnection(updated, projectKeys: storeProject.mcpScopeKeys))

    let newAuthKey = McpRegistryServerItem.vaultSecretKey(server: updated.vaultSlot, field: .header, name: "Authorization")
    let newTeamKey = McpRegistryServerItem.vaultSecretKey(server: updated.vaultSlot, field: .header, name: "X-Team")
    let newOAuthKey = McpRegistryServerItem.oauthTokenKey(server: updated.vaultSlot)
    XCTAssertEqual(client.storedVaultWhere[newAuthKey], IntegrationWhereScope(whereMode: .only, machines: ["macbook_pro"]))

    // Desktop signs into the new slot before retry; retry cleans old slot and preserves + widens new OAuth.
    client.seedVaultKey(newOAuthKey, value: "new-oauth")
    await store.retryCredentialUpdate()
    XCTAssertNil(store.retryCredentialsFor)
    let finalKeys = try await client.listSecretVaultKeys(fence: client.currentAccountFence())
    XCTAssertEqual(finalKeys, [newAuthKey, newTeamKey, newOAuthKey])
    XCTAssertEqual(client.storedVaultValues[newAuthKey], "new-auth")
    XCTAssertEqual(client.storedVaultValues[newTeamKey], "new-team")
    XCTAssertEqual(client.storedVaultWhere[newAuthKey], moved.whereScope)
    XCTAssertEqual(client.storedVaultWhere[newOAuthKey], moved.whereScope)

    // Stale edit with pre-rotation snapshot is rejected; new/duplicate server strips projectAccountId.
    var staleDraft = legacy
    staleDraft.enabled = false
    let staleError = await store.saveServer(staleDraft, secrets: [], editing: legacy)
    XCTAssertNotNil(staleError)

    var duplicate = updated
    duplicate.name = "errors-copy"
    duplicate.label = "Copy"
    duplicate.connectionId = nil
    let dupErr = await store.saveServer(duplicate, secrets: [], editing: nil, confirmedAccounts: [updated])
    XCTAssertNil(dupErr)
    let createdDup = try XCTUnwrap(store.server(named: "errors-copy"))
    XCTAssertNil(createdDup.projectAccountId)
    XCTAssertFalse(snapshot.access.allowsConnection(createdDup, projectKeys: storeProject.mcpScopeKeys))
  }

  @MainActor
  func testMcpEditSameDestRefusalServiceKeySwitchAndTransportReconciliation() async throws {
    let custom = try XCTUnwrap(McpRegistryServerItem(json: [
      "name": "custom", "url": "https://custom.example/mcp", "transport": "http",
      "connectionId": "cid-1", "headerNames": ["Authorization"], "enabled": true,
    ]))
    let oldAuthKey = McpRegistryServerItem.vaultSecretKey(server: custom.vaultSlot, field: .header, name: "Authorization")
    let client = PreviewMcpRegistryClient(servers: [custom], vaultKeys: [], vaultValues: [oldAuthKey: "orig-secret"])
    let store = McpRegistryStore(client: client)

    // Same-destination replacement must never overwrite the existing slot before commit succeeds.
    client.changeRevisionBeforeWrite = true
    let refusedReplace = await store.saveServer(
      custom,
      secrets: [McpSecretDraft(field: .header, name: "Authorization", value: "replaced-secret")],
      editing: custom
    )
    XCTAssertNotNil(refusedReplace)
    XCTAssertEqual(client.storedVaultValues[oldAuthKey], "orig-secret")

    // In-place destination change that alters serviceKey (custom -> Sentry vendor) is rejected.
    var switchedService = custom
    switchedService.url = "https://mcp.sentry.dev/mcp"
    let serviceErr = await store.saveServer(switchedService, secrets: [], editing: custom)
    XCTAssertNotNil(serviceErr)
    XCTAssertEqual(store.server(named: custom.name)?.url, custom.url)

    // A pinned catalogue label must not hide a change to a different service.
    var sentry = switchedService
    sentry.catalogueId = "sentry"
    let vendor = McpRegistryStore(client: PreviewMcpRegistryClient(servers: [sentry], vaultKeys: []))
    var notion = sentry
    notion.url = "https://mcp.notion.com/mcp"
    let wrongVendor = await vendor.saveServer(notion, secrets: [], editing: sentry)
    XCTAssertNotNil(wrongVendor)
    XCTAssertEqual(vendor.server(named: sentry.name), sentry)

    // Transport failure before commit cleans only the newly staged slot and keeps old slot intact.
    var asStdio = custom
    asStdio.transport = .stdio
    asStdio.url = nil
    asStdio.command = "npx"
    asStdio.args = ["-y", "@example/custom-mcp"]
    asStdio.headerNames = []
    asStdio.envNames = ["API_KEY"]
    client.nextWriteError = .transport
    let lostBeforeCommit = await store.saveServer(
      asStdio,
      secrets: [McpSecretDraft(field: .env, name: "API_KEY", value: "stdio-secret")],
      editing: custom
    )
    XCTAssertNotNil(lostBeforeCommit)
    let keysAfterLoss = try await client.listSecretVaultKeys(fence: client.currentAccountFence())
    XCTAssertEqual(keysAfterLoss, [oldAuthKey])
    XCTAssertEqual(client.storedVaultValues[oldAuthKey], "orig-secret")

    // Transport failure after commit reconciles via re-read, keeps new slot, and cleans up old slot.
    client.dropNextWriteResponse = true
    let reconciled = await store.saveServer(
      asStdio,
      secrets: [McpSecretDraft(field: .env, name: "API_KEY", value: "stdio-secret")],
      editing: custom
    )
    XCTAssertNil(reconciled)
    let saved = try XCTUnwrap(store.server(named: custom.name))
    XCTAssertEqual(saved.transport, .stdio)
    XCTAssertEqual(saved.projectAccountId, "cid-1")
    XCTAssertNotEqual(saved.connectionId, "cid-1")
    let newEnvKey = McpRegistryServerItem.vaultSecretKey(server: saved.vaultSlot, field: .env, name: "API_KEY")
    let keysAfterReconcile = try await client.listSecretVaultKeys(fence: client.currentAccountFence())
    XCTAssertEqual(keysAfterReconcile, [newEnvKey])
    XCTAssertEqual(client.storedVaultValues[newEnvKey], "stdio-secret")
  }
  #endif

  // MARK: - List answers

  func testListAnswersReplaceOnResetAndMergeDeltas() {
    let first = AccountProjectListState().applying(response(cursor: 3, reset: true, [
      project("a", name: "ade"),
      project("b", name: "website"),
    ]))
    XCTAssertEqual(first.cursor, 3)
    XCTAssertEqual(first.liveProjects.map(\.name), ["ade", "website"])

    // A delta replaces rows by id and keeps the rest.
    let removedB = project("b", name: "website", removedAt: 10)
    let delta = first.applying(response(cursor: 5, reset: false, [removedB, project("c", name: "docs")]))
    XCTAssertEqual(delta.cursor, 5)
    XCTAssertEqual(delta.liveProjects.map(\.name), ["ade", "docs"])
    XCTAssertEqual(delta.removedProjects.map(\.id), [removedB.id])

    // A reset drops rows the answer does not carry.
    let reset = delta.applying(response(cursor: 9, reset: true, [project("c", name: "docs")]))
    XCTAssertEqual(reset.liveProjects.map(\.name), ["docs"])
    XCTAssertTrue(reset.removedProjects.isEmpty)
  }

  func testMergedRowsAreNeitherLiveNorRemoved() {
    let state = AccountProjectListState().applying(response(cursor: 1, reset: true, [
      project("a", name: "ade", mergedInto: projectId("b")),
      project("b", name: "ade"),
    ]))
    XCTAssertEqual(state.liveProjects.map(\.id), [projectId("b")])
    XCTAssertTrue(state.removedProjects.isEmpty)
  }

  func testMergedTargetsFollowChainsToALiveProjectOnly() {
    // a -> b -> c (live); d -> e (removed); f -> a project the phone lacks.
    let state = AccountProjectListState().applying(response(cursor: 1, reset: true, [
      project("a", name: "ade", removedAt: 1, mergedInto: projectId("b")),
      project("b", name: "ade", removedAt: 2, mergedInto: projectId("c")),
      project("c", name: "ade"),
      project("d", name: "web", removedAt: 1, mergedInto: projectId("e")),
      project("e", name: "web", removedAt: 3),
      project("f", name: "docs", removedAt: 1, mergedInto: projectId("z")),
    ]))
    XCTAssertEqual(state.mergedTargets, [projectId("a"): projectId("c"), projectId("b"): projectId("c")])
    // A link follows the same chains: to the live project, to a removed one
    // (the link says removed, not unknown), or to a row the phone lacks.
    func link(_ seed: String) -> AccountProjectLinkTarget {
      resolveAccountProjectLink(id: projectId(seed), owner: nil, machineHint: nil, state: state, startOnOrder: { _ in [] })
    }
    XCTAssertEqual(link("a"), .noCopy(projectName: "ade"))
    XCTAssertEqual(link("d"), .removed)
    XCTAssertEqual(link("f"), .unknown)
  }

  // MARK: - Join

  func testJoinMatchesByCopyBeforeName() {
    // The card's folder is a copy of `other`, although its name is `ade`'s.
    let ade = project("a", name: "ade")
    let other = project("b", name: "fork", copies: [copy("b", machine: "mk-1", checkout: "project_1")])
    let join = hubJoinAccountProjects(
      cards: [card("card-1", identity: "owner/ade", copies: [("mk-1", "project_1")])],
      live: [ade, other],
      removed: []
    )
    XCTAssertEqual(join.accountIdByCardId["card-1"], other.id)
    XCTAssertEqual(join.unmatchedProjects.map(\.id), [ade.id])
  }

  func testJoinMatchesOldAddressesAndKeepsTheFirstClaim() {
    // Renamed on GitHub: the old address is an alias.
    let renamed = project("a", name: "ade-app", aliases: ["repo:github.com/owner/ade"])
    let join = hubJoinAccountProjects(
      cards: [
        card("first", identity: "owner/ade"),
        card("second", identity: "owner/ade-app"),
      ],
      live: [renamed],
      removed: []
    )
    XCTAssertEqual(join.accountIdByCardId["first"], renamed.id)
    // A second card of the same project stays a card of its own.
    XCTAssertNil(join.accountIdByCardId["second"])
    XCTAssertTrue(join.unmatchedProjects.isEmpty)
  }

  func testJoinHidesRemovedAndReportsUnknownRepositories() {
    let removed = project("a", name: "old", removedAt: 5)
    let join = hubJoinAccountProjects(
      cards: [
        card("removed-card", identity: "owner/old"),
        card("new-card", identity: "owner/new"),
        card("no-origin", identity: nil),
      ],
      live: [],
      removed: [removed]
    )
    XCTAssertEqual(join.hiddenCardIds, ["removed-card"])
    XCTAssertEqual(join.unknownIdentities, ["owner/new"])
    XCTAssertTrue(join.accountIdByCardId.isEmpty)
  }

  func testRemovedAddressThatALiveProjectHoldsDoesNotHide() {
    // Removed, then added again as a new row: the live row wins.
    let removed = project("a", name: "ade", removedAt: 5)
    let live = project("b", name: "ade")
    let join = hubJoinAccountProjects(cards: [card("card", identity: "owner/ade")], live: [live], removed: [removed])
    XCTAssertEqual(join.accountIdByCardId["card"], live.id)
    XCTAssertTrue(join.hiddenCardIds.isEmpty)
  }

  func testEnterpriseProjectsMatchOnlyByCopy() {
    let enterprise = project("a", name: "ade", host: "git.example.com",
                             copies: [copy("a", machine: "mk-1", checkout: "project_9")])
    let byName = hubJoinAccountProjects(cards: [card("name", identity: "owner/ade")], live: [enterprise], removed: [])
    XCTAssertNil(byName.accountIdByCardId["name"])
    let byCopy = hubJoinAccountProjects(
      cards: [card("copy", identity: nil, copies: [("mk-1", "project_9")])],
      live: [enterprise],
      removed: []
    )
    XCTAssertEqual(byCopy.accountIdByCardId["copy"], enterprise.id)
  }

  func testJoinUsesTheIdAMachineSentFirst() {
    let ade = project("a", name: "ade")
    let fork = project("b", name: "fork", copies: [copy("b", machine: "mk-1", checkout: "project_1")])
    let gone = project("c", name: "old", removedAt: 5)
    let merged = project("d", name: "ade-old", removedAt: 4, mergedInto: ade.id)
    let unknown = projectId("e")
    let join = hubJoinAccountProjects(
      cards: [
        // The sent id beats a copy and a name that point at `fork`.
        card("sent", identity: "owner/fork", copies: [("mk-1", "project_1")], sentId: ade.id),
        // A merged id claims the project it became; `ade` is taken, so this
        // card stays a card of its own and claims nothing else.
        card("merged", identity: "owner/fork", sentId: merged.id),
        card("removed", identity: "owner/ade", sentId: gone.id),
        // An id the list does not hold yet: ask for a read, then match by name.
        card("unknown", identity: "owner/fork", sentId: unknown),
      ],
      live: [ade, fork],
      removed: [gone],
      merged: [merged.id: ade.id]
    )
    XCTAssertEqual(join.accountIdByCardId, ["sent": ade.id, "unknown": fork.id])
    XCTAssertEqual(join.hiddenCardIds, ["removed"])
    XCTAssertEqual(join.unknownIdentities, ["id:\(unknown)"])
    XCTAssertTrue(join.unmatchedProjects.isEmpty)
  }

  func testResolverOrder() {
    let ade = project("a", name: "ade", copies: [copy("a", machine: "mk-1", checkout: "project_1")])
    let web = project("b", name: "web")
    let gone = project("c", name: "old", removedAt: 5)
    let resolver = hubAccountResolver(
      live: [ade, web],
      removed: [gone],
      merged: [projectId("m"): ade.id],
      accountMachineKey: { $0 == "machine:dev-1" ? "mk-1" : nil }
    )
    let cases: [(String?, String, String?, String?, String?)] = [
      // fleet key, checkout, identity, sent id -> expected
      (nil, "x", "owner/old", projectId("q"), projectId("q")),
      (nil, "x", nil, projectId("m"), ade.id),
      // The copy table beats a GitHub address that names another project.
      ("machine:dev-1", "project_1", "owner/web", nil, ade.id),
      ("machine:dev-2", "project_1", nil, nil, nil),
      (nil, "x", "owner/ade", nil, ade.id),
      (nil, "x", "owner/old", nil, gone.id),
      (nil, "x", "owner/none", nil, nil),
    ]
    for (fleetKey, checkout, identity, sent, expected) in cases {
      XCTAssertEqual(
        resolver.accountProjectId(fleetKey: fleetKey, checkoutId: checkout, repoIdentity: identity, sentId: sent),
        expected,
        "\(fleetKey ?? "-") \(checkout) \(identity ?? "-") \(sent ?? "-")"
      )
    }
  }

  func testFleetMergeKeysOnTheAccountProject() {
    let ade = project("a", name: "ade")
    let web = project("b", name: "web")
    let resolver = hubAccountResolver(live: [ade, web], removed: [], merged: [:], accountMachineKey: { _ in nil })
    // The workspace owner has `ade` in a folder named `work`, with no origin.
    var projectLink = MobileProjectSummary(id: "project_f", displayName: "work", rootPath: "/f/work",
                                       laneCount: 0, isAvailable: true, isCached: false)
    projectLink.accountProjectId = ade.id
    let machines = [
      fleetMachine("machine:one", [
        // `ade` again, under another folder name: joins the workspace card.
        rosterProject("project_1", folder: "ade-checkout", origin: nil, sentId: ade.id),
        // Same folder name as the workspace card, but the account says `web`.
        rosterProject("project_2", folder: "work", origin: nil, sentId: web.id),
      ]),
      fleetMachine("machine:two", [
        // `web` on a second computer, found by its GitHub address.
        rosterProject("project_3", folder: "website", origin: "github.com/owner/web", sentId: nil),
      ]),
    ]
    let merge = hubMergeFleetRosters(projectLink: [(project: projectLink, roster: nil)], machines: machines, resolver: resolver)
    XCTAssertEqual(merge.projectLocations["project_f"]?.map(\.project.id), ["project_1"])
    XCTAssertEqual(merge.extraProjects.count, 1)
    let webCard = merge.extraProjects[0].summary.id
    XCTAssertEqual(merge.projectLocations[webCard]?.map(\.project.id), ["project_2", "project_3"])
    XCTAssertEqual(merge.accountIdByCardId, ["project_f": ade.id, webCard: web.id])

    // Without an account the same folder name merges, and `ade-checkout` does not.
    let plain = hubMergeFleetRosters(projectLink: [(project: projectLink, roster: nil)], machines: machines)
    XCTAssertEqual(plain.projectLocations["project_f"]?.map(\.project.id), ["project_2"])
  }

  /// A project DAEX hosts has no copy left once its cloud computers are
  /// deleted: only its address names its saved chats. They stay on its card and
  /// in its Work list, as a GitHub project's do, also after it went to GitHub.
  func testAHostedProjectKeepsTheSavedWorkOfDeletedCloudComputers() throws {
    let slug = "k3jd92ksla0x1mfpq7rt5uvw"
    let address = "git.ade-app.dev/p/\(slug)"
    var hosted = AccountProject(
      id: projectId("a"), host: "daex", repoId: nil, repoKey: "repo:\(address)", owner: "p", name: "Notes",
      defaultBranch: nil, addedAt: 1, removedAt: nil, mergedInto: nil, aliases: ["repo:\(address)"], copies: []
    )
    hosted.storageKind = "daex"
    let published = project("b", name: "notes", aliases: ["repo:github.com/owner/notes", "repo:\(address)"])
    let machines = [fleetMachine("cloud-saved:gone", [
      rosterProject(address, folder: slug, origin: address, sentId: nil),
      rosterProject("other", folder: slug, origin: "git.ade-app.dev/p/\(String(slug.reversed()))", sentId: nil),
    ])]
    for account in [hosted, published] {
      let join = try XCTUnwrap(HubCardBuild(
        workspaceRosters: [], states: [], machines: machines, workspaceLinkKey: nil, computers: [:],
        governsHub: true, live: [account], removed: [], merged: [:], display: [:], directory: [],
        hidden: [], hasOwnComputer: false
      ).build()?.pass?.join)
      XCTAssertEqual(Array(join.accountIdByCardId.values), [account.id], account.host)
      XCTAssertTrue(join.unmatchedProjects.isEmpty, account.host)

      let checkouts = workRemoteMachineRepos(
        machines: machines, identity: nil, folderKey: slug,
        account: WorkAccountCopies(project: account) { _ in (ids: [], main: nil) }
      )
      XCTAssertEqual(checkouts.map(\.projectId), [address], account.host)
    }
  }

  func testBackgroundMergeHidesFoldedCheckoutsByBothMachineIdentities() throws {
    let stable = hubHiddenFolderKey(computerKey: "machine:one", projectId: "p1")
    let legacy = hubHiddenFolderKey(computerKey: "account-two", projectId: "p2")
    let input = HubCardBuild(
      workspaceRosters: [], states: [],
      machines: [
        fleetMachine("machine:one", [rosterProject("p1", folder: "work", origin: nil, sentId: nil)]),
        fleetMachine("machine:two", [rosterProject("p2", folder: "work", origin: nil, sentId: nil)]),
      ],
      workspaceLinkKey: nil,
      computers: [
        "machine:one": HubBuildComputer(accountKey: "account-one", name: "First", reachable: true),
        "machine:two": HubBuildComputer(accountKey: "account-two", name: "Second", reachable: true),
      ],
      governsHub: true, live: [], removed: [], merged: [:], display: [:], directory: [],
      hidden: [stable, legacy], hasOwnComputer: true
    )
    let result = try XCTUnwrap(input.build())
    XCTAssertEqual(result.hidden.count, 1)
    XCTAssertEqual(result.hidden.first?.keys, [stable, legacy])
    XCTAssertEqual(result.hidden.first?.computerKey, "account-one")
    XCTAssertTrue(result.presentations.isEmpty)
  }

  func testOldAndNewBrainRowsDecode() throws {
    let old = #"{"projectId":"p","displayName":"ade","booted":false,"runningCount":0,"attentionCount":0,"lanes":[],"chats":[]}"#
    let new = #"{"projectId":"p","displayName":"ade","booted":false,"runningCount":0,"attentionCount":0,"lanes":[],"chats":[],"accountProjectId":"ap_1","githubRepoId":42}"#
    let decoder = JSONDecoder()
    let oldRow = try decoder.decode(RemoteRosterProject.self, from: Data(old.utf8))
    let newRow = try decoder.decode(RemoteRosterProject.self, from: Data(new.utf8))
    XCTAssertNil(oldRow.accountProjectId)
    XCTAssertEqual(newRow.accountProjectId, "ap_1")
    XCTAssertEqual(newRow.githubRepoId, 42)
    // A roster delta's head carries the link too.
    var patched = oldRow
    patched.apply(head: try decoder.decode(RemoteRosterProjectHead.self, from: Data(new.utf8)))
    XCTAssertEqual(patched.asRemoteMachineProjectSummary.accountProjectId, "ap_1")
  }

  /// An open project loses its PRs tab only when the computer said it is not
  /// on GitHub (`repoOwner: null`), never because nobody has said yet.
  @MainActor
  func testPullRequestsHideOnlyForAProjectKnownNotOnGitHub() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: folder)
    defer { database.close() }
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: nil, rootPath: nil)
    XCTAssertFalse(service.projectSupportsPullRequests, "no project open")
    service.setActiveProjectForTesting(projectId: "p", rootPath: "/repo")
    XCTAssertTrue(service.projectSupportsPullRequests, "not in the list yet")
    for (fields, expected) in [
      ("", true),
      (#","repoOwner":null,"repoName":null"#, false),
      (#","repoOwner":"owner","repoName":"repo""#, true),
      (#","repoOwner":null,"repoName":null,"githubRepoId":42"#, true),
      (#","repoScopeKey":"repo:gitlab.com/owner/repo""#, false),
    ] {
      let row = #"{"id":"p","displayName":"Repo","rootPath":"/repo","laneCount":0,"isAvailable":true,"isCached":true\#(fields)}"#
      service.seedRemoteProjectCatalogForTesting([try JSONDecoder().decode(MobileProjectSummary.self, from: Data(row.utf8))])
      XCTAssertEqual(service.projectSupportsPullRequests, expected, fields)
    }
  }

  func testOnlyGitHubOriginsGiveANameToMatch() {
    let cases: [(String?, String?)] = [
      ("github.com/Owner/Repo", "owner/repo"),
      ("gitlab.com/owner/repo", nil),
      ("https://github.com/Owner/Repo.git", "owner/repo"),
      ("git@github.com:Owner/Repo.git", "owner/repo"),
      ("ssh://git@github.com/owner/repo", "owner/repo"),
      ("https://gitlab.com/owner/repo.git", nil),
      ("git@gitlab.com:owner/repo.git", nil),
      (nil, nil),
    ]
    for (origin, expected) in cases {
      XCTAssertEqual(hubGitHubRepoIdentity(originUrl: origin), expected, origin ?? "nil")
    }
  }

  // MARK: - Fixtures

  // MARK: - Start on

  /// Start on decides which computer a new lane or chat runs on. The computer
  /// used last goes first only while it can start; then the copies (main,
  /// live, newest); then computers that need a copy; offline copies come last
  /// and are never the default.
  func testStartOnOrderAndDefault() {
    func row(_ key: String, _ kind: StartOnCandidate.Kind, main: Bool = true, live: Bool = false, seen: Double = 0) -> StartOnCandidate {
      StartOnCandidate(accountMachineKey: key, fleetKey: nil, name: key, kind: kind,
                       isMain: main, lastSeenAt: seen, isLive: live)
    }
    let rows = [
      row("offline-new", .offline, seen: 9),
      row("clone-b", .cloneFirst),
      row("copy-old", .copy, seen: 1),
      row("copy-live", .copy, live: true, seen: 2),
      row("clone-a", .cloneFirst),
      row("copy-side", .copy, main: false, live: true, seen: 8),
      row("copy-new", .copy, seen: 5),
      row("offline-old", .offline, seen: 3),
    ]
    let cases: [(last: String?, order: [String])] = [
      (nil, ["copy-live", "copy-new", "copy-old", "copy-side", "clone-a", "clone-b", "offline-new", "offline-old"]),
      ("copy-old", ["copy-old", "copy-live", "copy-new", "copy-side", "clone-a", "clone-b", "offline-new", "offline-old"]),
      // An offline computer used last does not jump the queue.
      ("offline-old", ["copy-live", "copy-new", "copy-old", "copy-side", "clone-a", "clone-b", "offline-new", "offline-old"]),
    ]
    for (last, order) in cases {
      let ordered = resolveStartOn(rows, lastMachineKey: last)
      XCTAssertEqual(ordered.map(\.accountMachineKey), order, "last: \(last ?? "none")")
      XCTAssertEqual(startOnDefault(ordered)?.accountMachineKey, order.first)
    }
    let onlyOffline = resolveStartOn([row("a", .offline), row("b", .offline, seen: 4)], lastMachineKey: "a")
    XCTAssertNil(startOnDefault(onlyOffline))
  }

  // MARK: - Account server

  /// The retry id stops a second hosted project after a lost answer, and the
  /// publish codes pick the phone's next step.
  func testCreateAndPublishMatchTheServerContract() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [AccountProjectsStub.self]
    let client = AccountProjectsClient(session: URLSession(configuration: config))
    let base = try XCTUnwrap(URL(string: "https://account.test"))
    func sent(status: Int, _ answer: String, _ call: () async throws -> Void) async throws -> (fields: NSDictionary, error: AccountProjectsClient.ChangeError?) {
      AccountProjectsStub.answer = (status, Data(answer.utf8))
      var refusal: AccountProjectsClient.ChangeError?
      do { try await call() } catch { refusal = try XCTUnwrap(error as? AccountProjectsClient.ChangeError) }
      return (try XCTUnwrap(JSONSerialization.jsonObject(with: AccountProjectsStub.body) as? NSDictionary), refusal)
    }

    let made = #"{"project":{"id":"ap_1","repoKey":"repo:daex/p/x","name":"App","host":"daex","addedAt":1},"cursor":1}"#
    for requestId in ["try-1", nil] {
      let create = try await sent(status: 201, made) {
        _ = try await client.createHosted(baseURL: base, token: "t", name: "App", requestId: requestId) { nil }
      }
      var expected: [String: Any] = ["name": "App", "initialSeed": true]
      expected["requestId"] = requestId
      XCTAssertEqual(create.fields, expected as NSDictionary)
      XCTAssertNil(create.error)
    }

    for (code, status, existing) in [
      ("repo_name_taken", 409, false), ("destination_not_empty", 409, true), ("public_publish_requires_desktop", 422, false),
    ] {
      let publish = try await sent(status: status, #"{"error":{"code":"\#(code)","message":"No."}}"#) {
        _ = try await client.publishDirect(baseURL: base, token: "t", projectId: projectId("a"), owner: "octo", name: "app",
                                           description: nil, isPrivate: true, existingEmptyRepo: existing) { nil }
      }
      var expected: [String: Any] = ["name": "app", "owner": "octo", "isPrivate": true]
      if existing { expected["existingEmptyRepo"] = true }
      XCTAssertEqual(publish.fields, expected as NSDictionary)
      XCTAssertEqual(publish.error?.code, code)
      XCTAssertEqual(publish.error?.unconfirmed, false)
    }
  }

  /// A refusal keeps the server's words, code and links; only a refused
  /// sign-in asks the person to sign in again.
  func testARefusalKeepsTheServersAnswer() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [AccountProjectsStub.self]
    let client = AccountProjectsClient(session: URLSession(configuration: config))
    let base = try XCTUnwrap(URL(string: "https://account.test"))
    let cases: [(status: Int, answer: String, code: String?, message: String?)] = [
      (403, #"{"error":{"code":"verification_required","message":"Connect GitHub or add a card."}}"#,
       "verification_required", "Connect GitHub or add a card."),
      (403, #"{"error":"This computer was signed out.","code":"machine_signed_out"}"#, "machine_signed_out", "This computer was signed out."),
      (401, #"{"error":{"code":"unauthorized","message":"No."}}"#, "unauthorized", nil),
      (403, "<html>", nil, nil),
    ]
    for item in cases {
      AccountProjectsStub.answer = (item.status, Data(item.answer.utf8))
      do {
        _ = try await client.remove(baseURL: base, token: "t", projectId: projectId("a"))
        XCTFail("\(item.status) was accepted")
      } catch let error as AccountProjectsClient.ChangeError {
        XCTAssertEqual(error.code, item.code)
        if let message = item.message { XCTAssertEqual(error.message, message) }
        XCTAssertEqual(error.message.contains("again, then try again"), item.status == 401, item.answer)
      }
    }
  }

  /// iOS sends a wait again after a suspend, and its token expired meanwhile.
  /// That 401 gets a new token and more tries. A sign-in that the server always
  /// refuses gets a fixed number of requests, so a signed-out phone stops.
  func testARefusedWaitForChangesTriesAgainAndASignedOutOneStops() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [AccountProjectsStub.self]
    let client = AccountProjectsClient(session: URLSession(configuration: config))
    let base = try XCTUnwrap(URL(string: "https://account.test"))
    let refusal = (status: 401, data: Data(#"{"error":{"code":"unauthorized","message":"No."}}"#.utf8))
    typealias Step = AccountChangesRetry.Step

    AccountProjectsStub.tokens = []
    AccountProjectsStub.firstAnswers = [refusal]
    AccountProjectsStub.answer = (200, Data(#"{"cursor":9}"#.utf8))
    let cursor = try await client.changes(baseURL: base, token: "expired", since: 8) { "new" }
    XCTAssertEqual(cursor, 9)
    XCTAssertEqual(AccountProjectsStub.tokens, ["Bearer expired", "Bearer new"])

    AccountProjectsStub.answer = refusal
    let signIn = AccountPairingAuthorization(ownerId: "user", generation: 1)
    let wait = AccountChangesRetry.Wait(authorization: signIn, cursor: 8)
    var retry = AccountChangesRetry()
    func step(_ error: Error, inBackground: Bool = false) -> Step {
      retry.step(after: error, of: wait, inBackground: inBackground)
    }
    // With a new token each time, and with none (the session ended).
    for (token, requests) in [("new", 6), (nil, 3)] as [(String?, Int)] {
      AccountProjectsStub.tokens = []
      retry = AccountChangesRetry()
      var steps: [Step] = []
      repeat {
        do {
          _ = try await client.changes(baseURL: base, token: "old", since: 8) { token }
          XCTFail("A refused sign-in was accepted.")
          break
        } catch {
          steps.append(step(error))
        }
      } while steps.last?.pause != nil && steps.count < 10
      XCTAssertEqual(steps, [Step(pause: 15, isReported: false), Step(pause: 30, isReported: false), Step(pause: nil, isReported: true)])
      XCTAssertEqual(AccountProjectsStub.tokens.count, requests)
    }

    // The list read that succeeds next proves the sign-in, so the wait starts
    // again, also on a phone that sleeps in every wait.
    let refused = AccountProjectsClient.ListError.unauthorized
    for _ in 0..<5 {
      XCTAssertTrue(retry.mayStart(wait))
      XCTAssertEqual(step(refused), Step(pause: 15, isReported: false))
    }
    // In the background a refusal does not count and sends no report.
    for _ in 0..<3 { XCTAssertEqual(step(refused, inBackground: true), Step(pause: 15, isReported: false)) }
    XCTAssertEqual(step(refused), Step(pause: 30, isReported: false))

    // A bad connection between the refusals does not keep a refused wait alive.
    retry = AccountChangesRetry()
    let mixed: [AccountProjectsClient.ListError] = [refused, .transport, refused, .transport, refused]
    XCTAssertEqual(mixed.map { step($0).pause }, [15, 15, 30, 30, nil])

    // An answer that would repeat stops the wait until the list or the sign-in changes.
    XCTAssertNil(step(AccountProjectsClient.ListError.unreadable).pause)
    XCTAssertFalse(retry.mayStart(wait))
    XCTAssertTrue(retry.mayStart(.init(authorization: signIn, cursor: 9)))
  }

  // MARK: - Upgrade

  /// A list saved before the projects DAEX hosts still shows offline, and its
  /// cursor goes so the next read gets the whole list.
  func testAnOlderCacheShowsOfflineAndReadsTheWholeListNext() throws {
    func cache(version: Int) -> Data {
      Data("""
      {"version":\(version),"userId":"user_1","fetchedAt":1,"display":{},"state":{"cursor":7,"rows":{"\(projectId("a"))":
      {"id":"\(projectId("a"))","host":"github.com","repoKey":"repo:github.com/owner/ade","owner":"owner","name":"ade","addedAt":1,"aliases":[],"copies":[]}}}}
      """.utf8)
    }
    let old = try XCTUnwrap(AccountProjectStore.decodeCache(cache(version: 1), userId: "user_1"))
    XCTAssertEqual(old.state.liveProjects.map(\.name), ["ade"])
    XCTAssertEqual(old.state.liveProjects.first?.storageKind, "github")
    XCTAssertNil(old.state.cursor)
    XCTAssertEqual(AccountProjectStore.decodeCache(cache(version: 2), userId: "user_1")?.state.cursor, 7)
    XCTAssertNil(AccountProjectStore.decodeCache(cache(version: 1), userId: "user_2"))
    XCTAssertNil(AccountProjectStore.decodeCache(cache(version: 3), userId: "user_1"))
  }

  // MARK: - What may reach GitHub

  /// A private address must never be asked of GitHub as `owner/name`, and a
  /// real GitHub user named `p` still works.
  func testOnlyAGitHubAddressNamesAGitHubRepository() {
    let slug = "k3jd92ksla0x1mfpq7rt5uvw"
    let cases: [(origin: String?, repo: String?)] = [
      ("github.com/p/site", "p/site"),
      ("repo:github.com/Octo/App", "Octo/App"),
      ("https://github.com/octo/app.git", "octo/app"),
      ("https://token@github.com/octo/app/", "octo/app"),
      ("git@github.com:octo/app.git", "octo/app"),
      ("ssh://git@github.com:22/octo/app.git", "octo/app"),
      ("git.ade-app.dev/p/\(slug)", nil),
      ("https://git-dev.ade-app.dev/p/\(slug).git", nil),
      ("https://github.com.evil.example/octo/app", nil),
      ("https://evil.example/github.com/octo/app", nil),
      ("https://evil.example/x@github.com/octo/app", nil),
      ("gitlab.com/octo/app", nil),
      ("github.com/octo", nil),
      (nil, nil),
    ]
    for item in cases {
      XCTAssertEqual(gitHubRepo(fromOrigin: item.origin)?.fullName, item.repo, item.origin ?? "none")
    }
    var hosted = project("a", name: slug, host: "daex")
    hosted.storageKind = "daex"
    XCTAssertNil(hosted.gitHubRepo)
    XCTAssertNil(project("b", name: "app", host: "github.example.com").gitHubRepo)
    XCTAssertEqual(project("c", name: "app").gitHubRepo?.fullName, "owner/app")
  }

  /// The phone refuses what the account server refuses.
  func testNamesFollowTheServersRules() {
    for owner in ["a", "octo-cat", "A1", String(repeating: "a", count: 39)] { XCTAssertTrue(GitHubOwnerName.isValid(owner), owner) }
    for owner in ["", "-a", "a-", "a--b", "a_b", "a b", "a\n", String(repeating: "a", count: 40)] {
      XCTAssertFalse(GitHubOwnerName.isValid(owner), owner)
    }
    for name in ["App", "My app 2", String(repeating: "a", count: 100)] { XCTAssertTrue(ProjectName.isValid(name), name) }
    for name in ["", "  ", ".app", "a/b", "a\\b", "a\u{200B}b", String(repeating: "a", count: 101)] {
      XCTAssertFalse(ProjectName.isValid(name), name)
    }
    for name in ["app", "my.app_2"] { XCTAssertTrue(ProjectRepositoryName.isValid(name), name) }
    for name in ["", "a b", "app.git", "..", "app\n", String(repeating: "a", count: 101)] {
      XCTAssertFalse(ProjectRepositoryName.isValid(name), name)
    }
  }

  /// The open project's computer holds a second clone of the repository. A
  /// command for a lane or a chat there names that clone's project on the wire,
  /// with the lane's own id: in the open project it would change another lane,
  /// or answer nobody.
  @MainActor
  func testCommandsForTheOpenComputersOtherCloneNameThatClone() async throws {
    let (service, database, lead) = try serviceWithTwoClones()
    let machineKey = try XCTUnwrap(service.workspaceMachineKey)

    func sent(_ action: String, _ run: @escaping @MainActor () async -> Void) async throws -> (projectId: String?, args: [String: Any]?) {
      try await self.sent(action, by: service, run)
    }

    let lane = try await sent("lanes.rename") {
      try? await service.renameLane(workRemoteLaneId(machineKey: machineKey, laneId: "lane-clone"), name: "Renamed")
    }
    XCTAssertEqual(lane.projectId, "clone")
    XCTAssertEqual(lane.args?["laneId"] as? String, "lane-clone")

    // A notification's Approve names only the chat, and the Work tab may never have listed it.
    let chat = try await sent("chat.approve") {
      _ = await service.sendRemoteCommand(.approveSession, payload: ["sessionId": "chat-clone", "itemId": "item"])
    }
    XCTAssertEqual(chat.projectId, "clone")

    // A lane both clones list goes nowhere by its id alone, and to the clone
    // that the lane id or the caller's project names.
    let both = workRemoteLaneId(machineKey: machineKey, laneId: "lane-both")
    XCTAssertThrowsError(try service.laneRepo(laneId: both))
    let clone = try XCTUnwrap(service.workspaceMachineOtherCheckouts().first)
    let picked = try await sent("lanes.rename") {
      try? await service.renameLane(service.copyLaneIds(of: [clone]).laneId(both, in: clone), name: "Renamed")
    }
    XCTAssertEqual(picked.projectId, "clone")
    XCTAssertEqual(picked.args?["laneId"] as? String, "lane-both")

    // Settings › Sharing changes who can open a lane, so it acts only in the
    // copy that has it: not when both do, nor when neither is known to.
    let copies = [
      ProjectCopyMachine(id: "", name: "Mac Studio", projectId: nil, rootPath: nil),
      ProjectCopyMachine(repo: clone),
    ]
    XCTAssertEqual(service.laneShareLiveCopy(among: copies, laneId: "lane-clone"), .one(copies[1]))
    XCTAssertEqual(service.laneShareLiveCopy(among: copies, laneId: "lane-both"), .ambiguous(machineName: "Mac Studio"))
    XCTAssertEqual(service.laneShareLiveCopy(among: copies, laneId: "lane-nowhere"), .unknown(machineName: "Mac Studio"))

    // No roster lists an archived lane. Archived in both, the copy that
    // answered about it is not the only one.
    let archivedId = workRemoteLaneId(machineKey: machineKey, laneId: "lane-archived")
    SyncLaneCheckouts.shared.note(laneId: archivedId, projectId: "clone")
    XCTAssertEqual(service.laneShareLiveCopy(among: copies, laneId: "lane-archived"), .one(copies[1]))
    var archived = try XCTUnwrap(laneRemoteRosterSnapshots(clone).first).lane
    archived.id = "lane-archived"
    try database.replaceLaneSnapshots([archived])
    XCTAssertEqual(service.laneShareLiveCopy(among: copies, laneId: "lane-archived"), .ambiguous(machineName: "Mac Studio"))
    // Nor when one copy lists it and the other has it archived.
    SyncLaneCheckouts.shared.note(laneId: workRemoteLaneId(machineKey: machineKey, laneId: "lane-main"), projectId: "clone")
    XCTAssertEqual(service.laneShareLiveCopy(among: copies, laneId: "lane-main"), .ambiguous(machineName: "Mac Studio"))

    // The clone's Lead is found before its chat opens, and from either scope
    // an open chat has; a chat of the clone names the clone for its lane.
    XCTAssertEqual(service.currentLead(sessionId: "chat-clone"), lead)
    service.setCrossProjectChatScope(sessionId: "chat-clone", projectId: "clone", projectRootPath: "/clone/Repo")
    XCTAssertEqual(service.currentLead(sessionId: "chat-clone"), lead)
    service.setRemoteMachineChatScope(
      sessionId: "chat-clone", machineKey: machineKey, projectId: "clone", projectRootPath: "/clone/Repo"
    )
    XCTAssertEqual(service.currentLead(sessionId: "chat-clone"), lead)
    let bundle = try await sent("chat.openBundle") {
      _ = await service.fetchChatOpenBundle(sessionId: "chat-clone", laneId: both)
    }
    XCTAssertEqual(bundle.projectId, "clone")
    XCTAssertEqual(bundle.args?["laneId"] as? String, "lane-both")
  }

  /// Two copies of a folder have a Lead with one id. Deleting it, from either
  /// copy, names only that copy's threads: the other copy's are live work.
  @MainActor
  func testALeadDeleteNeverNamesTheThreadsOfTheOtherCopy() throws {
    let (service, _, _) = try serviceWithTwoClones()
    let machineKey = try XCTUnwrap(service.workspaceMachineKey)
    let mainLead = try XCTUnwrap(service.rosterProjects.first { $0.projectId == "main" }?.chats.first { $0.id == "lead" })
    let clone = try XCTUnwrap(service.workspaceMachineOtherCheckouts().first)
    let cloneLead = try XCTUnwrap(clone.chats.first { $0.id == "lead" })

    func threads(of lead: TerminalSessionSummary, listed: [TerminalSessionSummary]) -> [String] {
      service.leadDeletePlan(
        for: lead,
        at: service.place(ofSession: lead.id),
        sessions: service.leadDeleteCandidateSessions(of: lead, additional: listed),
        chatSummaries: [:],
        listedCount: 0
      )?.threads.map(\.id).sorted() ?? []
    }

    let listed = clone.chats.map { workRemoteChatRow($0, in: clone) }
    XCTAssertEqual(threads(of: mainLead.asTerminalSessionSummary(laneName: ""), listed: listed), ["thread-both", "thread-main"])
    XCTAssertEqual(threads(of: mainLead.asTerminalSessionSummary(laneName: ""), listed: []), ["thread-both", "thread-main"])

    service.setRemoteMachineChatScope(
      sessionId: "lead", machineKey: machineKey, projectId: "clone", projectRootPath: "/clone/Repo"
    )
    XCTAssertEqual(threads(of: workRemoteChatRow(cloneLead, in: clone), listed: listed), ["thread-both", "thread-clone"])
    XCTAssertEqual(threads(of: workRemoteChatRow(cloneLead, in: clone), listed: []), ["thread-both", "thread-clone"])
  }

  /// A lane's delete goes to the copy its id means, never to the open project
  /// because that one is open; and nowhere while two copies can be meant.
  @MainActor
  func testALaneDeleteGoesToTheCopyItsIdMeans() async throws {
    let (service, _, _) = try serviceWithTwoClones()
    let machineKey = try XCTUnwrap(service.workspaceMachineKey)
    let clone = try XCTUnwrap(service.workspaceMachineOtherCheckouts().first)

    let named = try await sent("lanes.delete", by: service) {
      let laneId = workRemoteLaneId(machineKey: machineKey, laneId: "lane-both", checkoutProjectId: "clone")
      guard let place = try? service.place(ofLane: laneId) else { return }
      _ = service.beginLaneDeletion(laneId, at: place)
    }
    XCTAssertEqual(named.projectId, "clone")
    XCTAssertEqual(named.args?["laneId"] as? String, "lane-both")

    let onlyThere = try await sent("lanes.delete", by: service) {
      let laneId = workRemoteLaneId(machineKey: machineKey, laneId: "lane-clone")
      guard let place = try? service.place(ofLane: laneId) else { return }
      _ = service.beginLaneDeletion(laneId, at: place)
    }
    XCTAssertEqual(onlyThere.projectId, "clone")

    let ambiguous = await firstSent("lanes.delete", by: service) {
      let laneId = workRemoteLaneId(machineKey: machineKey, laneId: "lane-both")
      guard let place = try? service.place(ofLane: laneId) else { return }
      _ = service.beginLaneDeletion(laneId, at: place)
    }
    XCTAssertNil(ambiguous)

    // A lane restored in the clone comes back under an id that leads there,
    // although the open project has a lane with it too.
    var restored: String?
    let lane = try XCTUnwrap(laneRemoteRosterSnapshots(clone).first { $0.lane.id.hasSuffix("lane-both") }).lane
    var reply = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(lane)) as? [String: Any])
    reply["id"] = "lane-both"
    _ = try await sent(
      "lanes.restoreDeleted", by: service,
      result: ["lane": reply, "branchName": "lane-both", "restoredUncommitted": true]
    ) {
      restored = try? await service.restoreDeletedLane(
        "deleted", targetProjectId: clone.markedProjectId, targetProjectRootPath: clone.rootPath
      ).lane.id
    }
    XCTAssertEqual(restored, workRemoteLaneId(machineKey: machineKey, laneId: "lane-both", checkoutProjectId: "clone"))
  }

  /// The menu names one copy. When the id means another copy at the send, the
  /// delete goes to neither, and the person reads why.
  @MainActor
  func testADeleteWhoseOwnerChangedSendsNothing() async throws {
    let (service, _, _) = try serviceWithTwoClones()
    let machineKey = try XCTUnwrap(service.workspaceMachineKey)
    let laneId = "lane-both"
    let chatPlace = service.place(ofSession: "lead")
    let cloneLane = workRemoteLaneId(machineKey: machineKey, laneId: laneId, checkoutProjectId: "clone")
    let clonePlace = try service.place(ofLane: cloneLane)
    service.setRemoteMachineChatScope(
      sessionId: "lead", machineKey: machineKey, projectId: "clone", projectRootPath: "/clone/Repo"
    )

    var refusals: [String] = []
    func refused(_ action: String, _ run: @escaping @MainActor () async throws -> Void) async {
      let command = await firstSent(action, by: service) {
        do { try await run() } catch { refusals.append(error.localizedDescription) }
      }
      XCTAssertNil(command, action)
    }
    await refused("chat.delete") { try await service.deleteChatSession(sessionId: "lead", at: chatPlace) }
    await refused("chat.archive") { try await service.archiveChatSession(sessionId: "lead", at: chatPlace) }
    await refused("lanes.delete") { try await service.deleteLane(laneId, at: clonePlace) }
    XCTAssertEqual(refusals, Array(repeating: syncPlaceChangedError.localizedDescription, count: 3))
    XCTAssertEqual(service.pendingOperationCount, 0)

    let current = try await sent("chat.delete", by: service) {
      try? await service.deleteChatSession(sessionId: "lead", at: service.place(ofSession: "lead"))
    }
    XCTAssertEqual(current.projectId, "clone")
  }

  /// A lane takes every chat in it. One that starts while an earlier lane is
  /// deleted was on no screen, so its lane and the Lead stay, also when the
  /// computer does not answer the next try.
  @MainActor
  func testALeadDeleteNeverTakesAChatThatCameAfterThePress() async throws {
    let (service, _, _) = try serviceWithTwoClones()
    let roster = try XCTUnwrap(service.rosterProjects.first { $0.projectId == "main" }?.chats)
    var chats = roster.filter { $0.id != "chat-main" }.map { $0.asTerminalSessionSummary(laneName: "") }
    var helper = try XCTUnwrap(chats.first { $0.id == "thread-main" })
    helper.id = "helper"
    helper.laneId = "lane-main"
    chats.append(helper)
    var late = helper
    late.id = "late"
    late.laneId = "lane-both"
    let plan = try XCTUnwrap(service.leadDeletePlan(
      for: try XCTUnwrap(chats.first { $0.id == "lead" }), at: service.place(ofSession: "lead"),
      sessions: chats, chatSummaries: [:], listedCount: 0
    ))
    let model = WorkLeadDeleteModel.model(for: plan, sync: service) { _ in }

    var answered: Set<String> = []
    var deleted: [String] = []
    var lists = 0
    var silentAt: Int?
    /// Answers as the computer until `isDone`.
    func serve(until isDone: () -> Bool) async throws {
      let limit = Date().addingTimeInterval(20)
      while !isDone() {
        guard Date() < limit else { return XCTFail("No end") }
        for id in service.capturedOutboundRequestIdsForTesting(type: "command") where answered.insert(id).inserted {
          let command = service.capturedCommandForTesting(requestId: id)
          var result: Any = ["ok": true]
          if command?.action == "lanes.delete" {
            deleted.append(service.capturedCommandArgsForTesting(requestId: id)?["laneId"] as? String ?? "")
          } else if command?.action == "chat.delete" {
            deleted.append("chat")
          } else if command?.action == "work.listSessions" {
            let isMain = command?.projectId == "main"
            if isMain { lists += 1 }
            guard !isMain || lists != silentAt else {
              service.failCapturedRequestForTesting(requestId: id, error: URLError(.timedOut))
              continue
            }
            let now = deleted.isEmpty ? chats : chats.filter { $0.id != "helper" } + [late]
            result = ["sessions": try JSONSerialization.jsonObject(with: JSONEncoder().encode(isMain ? now : []))]
          }
          service.completeCapturedRequestForTesting(requestId: id, result: result)
        }
        await Task.yield()
      }
    }
    func press() async throws {
      model.confirm()
      XCTAssertTrue(model.isRunning)
      try await serve { !model.isRunning }
    }

    model.start()
    try await serve { !model.isChecking }
    XCTAssertEqual(Set(model.lanesGoing.map(\.laneId)), ["lane-both", "lane-main"])

    try await press()
    XCTAssertEqual(deleted, ["lane-main"])
    XCTAssertEqual(model.newChats, ["late"])
    XCTAssertNotNil(model.stopped)

    // The next press confirms "late" too. The second list, right before the lane, does not come.
    silentAt = lists + 2
    try await press()
    XCTAssertEqual(deleted, ["lane-main"])
    XCTAssertNotNil(model.stopped)
    XCTAssertFalse(model.isDone)

    try await press()
    XCTAssertEqual(deleted, ["lane-main", "lane-both"])
    XCTAssertTrue(model.isDone)
  }

  /// A lane can be checked again while its first check has no answer yet. The
  /// late answer or time limit of the first one must not be what a delete counts on.
  @MainActor
  func testAnOlderCheckOfALaneNeverReplacesTheNewerOne() async throws {
    let (service, _, _) = try serviceWithTwoClones()
    let risk = SyncRemoteCommandDescriptor(action: "lanes.getDeleteRisk", policy: SyncRemoteCommandPolicy(viewerAllowed: true))
    service.setRemoteCommandDescriptorsForTesting([risk])
    let chats = try XCTUnwrap(service.rosterProjects.first { $0.projectId == "main" }?.chats)
      .filter { $0.id != "chat-main" }.map { $0.asTerminalSessionSummary(laneName: "") }
    let plan = try XCTUnwrap(service.leadDeletePlan(
      for: try XCTUnwrap(chats.first { $0.id == "lead" }), at: service.place(ofSession: "lead"),
      sessions: chats, chatSummaries: [:], listedCount: 0
    ))
    let model = WorkLeadDeleteModel.model(for: plan, sync: service) { _ in }
    let row = try XCTUnwrap(model.rows.first)
    func wait(_ isDone: () -> Bool) async {
      let limit = Date().addingTimeInterval(20)
      while !isDone(), Date() < limit { await Task.yield() }
      XCTAssertTrue(isDone())
    }
    func asked() -> [String] {
      service.capturedOutboundRequestIdsForTesting(type: "command")
        .filter { service.capturedCommandForTesting(requestId: $0)?.action == "lanes.getDeleteRisk" }
    }
    func answer(_ id: String, commits: Int) {
      service.completeCapturedRequestForTesting(requestId: id, result: ["dirty": false, "unpushedCommitCount": commits])
    }
    func commits() -> Int? {
      guard case .lane(let risk) = model.work[row.id] else { return nil }
      return risk.unpushedCommitCount
    }

    model.start()
    await wait { asked().count == 1 }
    // The computer goes off and comes back, so the lane is checked again.
    service.disconnect(clearCredentials: false)
    model.computersChanged()
    XCTAssertEqual(model.rows.first?.off, true)
    service.configureConnectedTransportForTesting()
    service.setRemoteCommandDescriptorsForTesting([risk])
    model.computersChanged()
    await wait { asked().count == 2 }

    let ids = asked()
    answer(ids[0], commits: 1)
    // A later question that goes the same way: once it is answered, so is the first one.
    let later = Task { await service.leadWorkCheck(of: row) }
    await wait { asked().count == 3 }
    answer(asked()[2], commits: 3)
    _ = await later.value
    XCTAssertEqual(model.work[row.id], .checking)
    answer(ids[1], commits: 2)
    await wait { commits() != nil }
    XCTAssertEqual(commits(), 2)

    // The same with the time limits, which no test waits for.
    var checks = WorkLeadWorkChecks()
    let first = checks.start("lane")
    checks.timeOut(first, of: "lane")
    XCTAssertEqual(checks.answers["lane"], .failed)
    checks.finish(first, of: "lane", .cloud(unpushed: false, restedAt: 5))
    XCTAssertEqual(checks.answers["lane"], .cloud(unpushed: false, restedAt: 5), "a late answer of the current check counts")

    let second = checks.start("lane")
    checks.timeOut(first, of: "lane")
    checks.finish(first, of: "lane", .cloud(unpushed: true, restedAt: 4))
    XCTAssertEqual(checks.answers["lane"], .checking)
    checks.finish(second, of: "lane", .failed)
    checks.finish(first, of: "lane", .cloud(unpushed: true, restedAt: 4))
    XCTAssertEqual(checks.answers["lane"], .failed)
    XCTAssertEqual(checks.computer("lane"), .cloud(unpushed: false, restedAt: 5), "a failed check keeps the confirmed rest")
  }

  /// A sleeping computer is not asked for its chats, so only the same one, in
  /// the same rest, may go with what the person saw.
  func testASleepingLaneGoesOnlyWithTheComputerThatThePersonSaw() throws {
    let target = CloudLaneDeleteTarget(instanceId: "box", accountMachineKey: "Key", laneId: "lane", laneName: "Lane", unpushed: false)
    func isUnchanged(id: String = "box", status: String = "stopped", key: String = "key", lane: String = "lane", rest: Int = 5) throws -> Bool {
      let json = #"{"id":"\#(id)","status":"\#(status)","metadata":{"ade_machine_key":"\#(key)","ade_lane_id":"\#(lane)"},"backups":{"saved":true,"restedAt":\#(rest)}}"#
      let now = try JSONDecoder().decode(CloudServerInstance.self, from: Data(json.utf8))
      return target.isUnchanged(now, resting: true, restedAt: 5)
    }
    XCTAssertTrue(try isUnchanged())
    XCTAssertFalse(try isUnchanged(status: "running"))
    XCTAssertFalse(try isUnchanged(status: "deleted"))
    XCTAssertFalse(try isUnchanged(rest: 6))
    XCTAssertFalse(try isUnchanged(id: "box-2"))
    XCTAssertFalse(try isUnchanged(key: "other"))
    XCTAssertFalse(try isUnchanged(lane: "other"))
  }

  /// A chat asked for in one copy is there or nowhere: another copy's chat with
  /// the same id is other work.
  @MainActor
  func testAChatNamedWithItsCopyIsNotFoundInAnother() throws {
    let (service, _, _) = try serviceWithTwoClones()
    func project(of chatId: String, in projectId: String?) -> String? {
      service.fleetChatLocation(
        sessionId: chatId, preferredMachineKey: service.workspaceMachineKey, preferredProjectId: projectId
      )?.projectId
    }
    XCTAssertEqual(project(of: "lead", in: "clone"), "clone")
    XCTAssertNil(project(of: "thread-main", in: "clone"))
    XCTAssertEqual(project(of: "thread-main", in: nil), "main")
  }

  /// The lane a launch reopens was in the clone. Until the computer says which
  /// copies it has, its id must not be saved as one of the open project's.
  @MainActor
  func testARestoredLaneOfTheCloneStaysThereBeforeTheRosterArrives() throws {
    let (service, _, _) = try serviceWithTwoClones(rosterArrives: false)
    let machineKey = try XCTUnwrap(service.workspaceMachineKey)
    let scope = service.screenScope
    let laneId = workRemoteLaneId(machineKey: machineKey, laneId: "lane-clone")
    AppRestorationStore.shared.setRoute(LanesTabRoute(laneId: laneId), for: .lanes, scope: scope)
    addTeardownBlock { @MainActor in
      AppRestorationStore.shared.setRoute(nil as LanesTabRoute?, for: .lanes, scope: scope)
    }
    let model = LanesRootModel(sync: service, fleet: MachineFleet(), pinnedLaneIds: LanePins(storage: ""))
    XCTAssertEqual(model.route.laneId, laneId)
    XCTAssertTrue(model.isWaiting(forLane: laneId))
  }

  /// The next account's chat with an old one's id must not be sent to the old
  /// account's computer.
  @MainActor
  func testAnAccountThatLeavesTakesTheRoutesOfItsChats() throws {
    let (service, _, _) = try serviceWithTwoClones()
    service.setRemoteMachineChatScope(
      sessionId: "old-chat", machineKey: "machine:old-mac", projectId: "old-project", projectRootPath: "/old"
    )
    service.removeAllPairingsForSignOut()
    XCTAssertNil(service.remoteMachineChat(sessionId: "old-chat"))
  }

  /// A link can open another project over the page that connects Linear or Jira.
  /// The sign-in must not go to that one. The repository's other copy has the
  /// same connection only when the account keeps it.
  @MainActor
  func testAConnectionIsNeverMadeInAProjectOpenedMeanwhile() async throws {
    let (service, _, _) = try serviceWithTwoClones()
    let page = service.openProject
    var outcome: LinearOAuthOutcome?
    func signIn() async -> (projectId: String?, args: [String: Any]?)? {
      await firstSent("cto.startLinearMobileOAuth", by: service) {
        outcome = await LinearOAuthRunner().connect(using: service, for: .project(page))
      }
    }
    let asked = await signIn()
    XCTAssertNotNil(asked)

    service.setActiveProjectForTesting(projectId: "clone", rootPath: "/clone/Repo")
    XCTAssertTrue(service.isSameProject(page, shared: true))
    XCTAssertFalse(service.isSameProject(page, shared: false))

    service.seedRemoteProjectCatalogForTesting([MobileProjectSummary(
      id: "other", displayName: "Other", rootPath: "/other", repoOwner: "owner", repoName: "other",
      laneCount: 1, isAvailable: true, isCached: true
    )])
    service.setActiveProjectForTesting(projectId: "other", rootPath: "/other")
    XCTAssertFalse(service.isSameProject(page, shared: true))
    outcome = nil
    let askedOther = await signIn()
    XCTAssertNil(askedOther)
    guard case .failed = outcome else { return XCTFail("The sign-in must say that another project is open.") }
  }

  /// The open project "main" and the copy "clone", both on the open computer.
  @MainActor
  private func serviceWithTwoClones(rosterArrives: Bool = true) throws -> (SyncService, DatabaseService, SessionLeadConfig) {
    let defaults = UserDefaults.standard
    let savedDefaults = [
      "ade.sync.hostProfile", "ade.sync.hostProfiles", "ade.sync.connectionDraft",
      "ade.sync.autoReconnectPausedByUser", "ade.sync.activeProjectHostIdentity", "ade.sync.remoteCommandDescriptors",
    ].map { ($0, defaults.object(forKey: $0)) }
    let database = DatabaseService(
      baseURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    )
    let service = SyncService(database: database)
    service.beginOutboundEnvelopeCaptureForTesting()
    service.configureConnectedTransportForTesting()
    addTeardownBlock { @MainActor in
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
      for (key, value) in savedDefaults { UserDefaults.standard.set(value, forKey: key) }
      SyncLaneCheckouts.shared.clear()
      database.close()
    }
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "host-two-clones", "deviceName": "Mac Studio"],
      "features": ["crossProjectChat": true],
    ])
    service.setRemoteCommandDescriptorsForTesting(["lanes.rename", "lanes.delete", "lanes.restoreDeleted", "chat.approve", "chat.openBundle", "chat.delete", "chat.archive"].map {
      SyncRemoteCommandDescriptor(action: $0, policy: SyncRemoteCommandPolicy(viewerAllowed: true))
    })
    service.seedRemoteProjectCatalogForTesting(["main", "clone"].map { id in
      MobileProjectSummary(
        id: id, displayName: "Repo", rootPath: "/\(id)/Repo", repoOwner: "owner", repoName: "repo",
        laneCount: 1, isAvailable: true, isCached: true
      )
    })
    service.setActiveProjectForTesting(projectId: "main", rootPath: "/main/Repo")
    // "lane-both" and the Lead "lead" are in both: a folder copied with its
    // `.ade`. Each copy's Lead has a thread of its own, and "thread-both".
    let lead = SessionLeadConfig(promotedAt: "2026-12-24T09:00:00Z", avatar: LeadAvatarConfig(manuallyCustomized: false))
    guard rosterArrives else { return (service, database, lead) }
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: try ["main", "clone"].map { id in
      RemoteRosterProject(
        projectId: id, rootPath: "/\(id)/Repo", displayName: "Repo", iconDataUrl: nil, lastOpenedAt: nil,
        booted: true, runningCount: 0, attentionCount: 0,
        lanes: ["lane-\(id)", "lane-both"].map {
          RemoteRosterLane(id: $0, name: id, color: nil, icon: nil, laneType: "worktree", branchRef: id)
        },
        chats: [
          try rosterChat("lead", leadOf: lead),
          try rosterChat("thread-\(id)", parentId: "lead"),
          try rosterChat("thread-both", parentId: "lead"),
          RemoteRosterChat(
            id: "chat-\(id)", laneId: "lane-\(id)", chatSessionId: nil, title: "Chat", provider: "codex", model: nil,
            toolType: "codex-chat", status: .awaiting, awaitingInput: true, pinned: nil, archived: nil, lastActivityAt: nil, preview: nil,
            lead: id == "clone" ? lead : nil
          ),
        ],
        repoOriginUrl: "https://github.com/owner/repo.git"
      )
    }))
    return (service, database, lead)
  }

  private func rosterChat(_ id: String, leadOf lead: SessionLeadConfig? = nil, parentId: String? = nil) throws -> RemoteRosterChat {
    let parent = parentId.map { #","orchestrationParentSessionId":"\#($0)","spawnKind":"subagent""# } ?? ""
    var chat = try JSONDecoder().decode(RemoteRosterChat.self, from: Data(
      #"{"id":"\#(id)","laneId":"lane-both","title":"\#(id)","toolType":"claude-chat","status":"idle"\#(parent)}"#.utf8
    ))
    chat.lead = lead
    return chat
  }

  /// The command `action` that `run` sends, answered with `result`. Nil when it
  /// sends none.
  @MainActor
  private func firstSent(
    _ action: String,
    by service: SyncService,
    result: Any = ["ok": true],
    _ run: @escaping @MainActor () async -> Void
  ) async -> (projectId: String?, args: [String: Any]?)? {
    service.resetOutboundEnvelopeCaptureForTesting()
    let task = Task { await run() }
    var id: String?
    for _ in 0..<50 where id == nil {
      await Task.yield()
      id = service.capturedOutboundRequestIdsForTesting(type: "command")
        .first { service.capturedCommandForTesting(requestId: $0)?.action == action }
    }
    guard let requestId = id else {
      task.cancel()
      return nil
    }
    let command = (service.capturedCommandForTesting(requestId: requestId)?.projectId, service.capturedCommandArgsForTesting(requestId: requestId))
    service.completeCapturedRequestForTesting(requestId: requestId, result: result)
    await task.value
    return command
  }

  @MainActor
  private func sent(
    _ action: String,
    by service: SyncService,
    result: Any = ["ok": true],
    _ run: @escaping @MainActor () async -> Void
  ) async throws -> (projectId: String?, args: [String: Any]?) {
    let command = await firstSent(action, by: service, result: result, run)
    return try XCTUnwrap(command, action)
  }

  private func projectId(_ seed: String) -> String {
    "ap_" + String(repeating: seed, count: 32)
  }

  private func project(
    _ seed: String,
    name: String,
    host: String = "github.com",
    removedAt: Double? = nil,
    mergedInto: String? = nil,
    aliases: [String]? = nil,
    copies: [AccountProjectCopy] = []
  ) -> AccountProject {
    AccountProject(
      id: projectId(seed),
      host: host,
      repoId: nil,
      repoKey: "repo:\(host)/owner/\(name)",
      owner: "owner",
      name: name,
      defaultBranch: nil,
      addedAt: Double(seed.unicodeScalars.first!.value),
      removedAt: removedAt,
      mergedInto: mergedInto,
      aliases: aliases ?? ["repo:\(host)/owner/\(name)"],
      copies: copies
    )
  }

  private func copy(_ seed: String, machine: String, checkout: String) -> AccountProjectCopy {
    AccountProjectCopy(projectId: projectId(seed), machineKey: machine, checkoutId: checkout,
                       rootPath: "/code/\(checkout)", isMain: true, lastSeenAt: 1)
  }

  private func card(
    _ id: String,
    identity: String?,
    copies: [(String, String)] = [],
    sentId: String? = nil
  ) -> HubAccountJoinCard {
    HubAccountJoinCard(
      cardId: id,
      repoIdentity: identity,
      copies: copies.map { HubAccountCopyRef(accountMachineKey: $0.0, checkoutId: $0.1) },
      accountProjectId: sentId
    )
  }

  private func rosterProject(_ id: String, folder: String, origin: String?, sentId: String?) -> RemoteRosterProject {
    RemoteRosterProject(
      projectId: id, rootPath: "/code/\(folder)", displayName: folder, iconDataUrl: nil, lastOpenedAt: nil,
      booted: false, runningCount: 0, attentionCount: 0, lanes: [], chats: [],
      repoOriginUrl: origin, accountProjectId: sentId
    )
  }

  private func fleetMachine(_ key: String, _ projects: [RemoteRosterProject]) -> MachineFleet.Machine {
    MachineFleet.Machine(machineKey: key, name: key, state: .live, projects: projects,
                         rosterRevision: 1, lastUpdateAt: nil, isPinned: true)
  }

  private func response(cursor: Int, reset: Bool, _ projects: [AccountProject]) -> AccountProjectListResponse {
    AccountProjectListResponse(cursor: cursor, reset: reset, projects: projects)
  }
}

/// Records the last body and every token, and gives the case's answer.
private final class AccountProjectsStub: URLProtocol {
  nonisolated(unsafe) static var answer = (status: 200, data: Data())
  /// Given once each, in order, before `answer`.
  nonisolated(unsafe) static var firstAnswers: [(status: Int, data: Data)] = []
  nonisolated(unsafe) static var body = Data()
  nonisolated(unsafe) static var tokens: [String] = []

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let answer = Self.firstAnswers.isEmpty ? Self.answer : Self.firstAnswers.removeFirst()
    Self.tokens.append(request.value(forHTTPHeaderField: "Authorization") ?? "")
    Self.body = request.httpBody ?? Data()
    if let stream = request.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var buffer = [UInt8](repeating: 0, count: 4096)
      while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 { Self.body.append(contentsOf: buffer[..<count]) }
    }
    let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: answer.data)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

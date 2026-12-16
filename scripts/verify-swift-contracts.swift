#!/usr/bin/env swift
import Foundation

// Minimal Swift Decodable subset matching openapi/cabinet-core.openapi.json
// and test/fixtures/host-contracts/*.json (no Xcode project required).

struct HomeConfig: Decodable {
    let activeCabinet: String?
    let defaultRoom: String?
    let lastActivePath: String?
    let lastActiveRoom: String?
}

struct RoomMeta: Decodable {
    let path: String
    let name: String
    let icon: String?
    let color: String?
    let theme: String?
    let isRoot: Bool
}

struct RoomsListResponse: Decodable {
    let defaultRoom: String?
    let home: HomeConfig
    let rooms: [RoomMeta]
}

struct FrontmatterData: Decodable {
    let title: String?
    let tags: [String]?
}

struct PageDocument: Decodable {
    let path: String
    let raw: String
    let content: String
    let frontmatter: FrontmatterData
    let assetBase: String
    let size: UInt64
    let modified: String?
}

struct BrowserTab: Decodable {
    let id: String
    let targetId: String
    let url: String
    let title: String
    let active: Bool
}

struct BrowserTabsResponse: Decodable {
    let tabs: [BrowserTab]
}

struct AgentRunInfo: Decodable {
    let id: String
    let conversationId: String
    let agent: String
    let provider: String
    let cabinet: String?
    let status: String
    let startedAt: String
    let completedAt: String?
    let exitCode: Int?
    let stdout: String
    let stderr: String
    let errorKind: String?
    let errorHint: String?
}

struct AutomationRunInfo: Decodable {
    let runId: String
    let capabilityId: String
    let hiddenOrigin: String?
    let ownedTargets: [String]
    let createdAt: String
}

struct AgentRunPair: Decodable {
    let agentRun: AgentRunInfo
    let automationRun: AutomationRunInfo
}

struct CoreEvent: Decodable {
    let channel: String
    let eventType: String
    let path: String?
    let timestamp: String
}

struct ApiErrorBody: Decodable {
    let error: String
    let code: String
}

struct DurableFavorite: Decodable {
    let id: String
    let url: String
    let title: String
    let faviconUrl: String?
}

struct DurableFolder: Decodable {
    let id: String
    let name: String
    let collapsed: Bool
    let items: [DurableFavorite]
}

struct DurableOpenTab: Decodable {
    let url: String
    let title: String
    let faviconUrl: String?
}

struct DurableBrowserWorkspace: Decodable {
    let version: Int
    let favorites: [DurableFavorite]
    let folders: [DurableFolder]
    let openTabs: [DurableOpenTab]
    let lastActiveUrl: String?
}

func loadData(_ dir: URL, _ file: String) throws -> Data {
    try Data(contentsOf: dir.appendingPathComponent(file))
}

let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let fixturesDir = cwd.appendingPathComponent("test/fixtures/host-contracts")
let decoder = JSONDecoder()

let rooms = try decoder.decode(RoomsListResponse.self, from: loadData(fixturesDir, "rooms-list.json"))
precondition(rooms.defaultRoom == "research" && rooms.rooms.count == 2)

let page = try decoder.decode(PageDocument.self, from: loadData(fixturesDir, "page-document.json"))
precondition(page.path == "research/notes/overview" && page.modified == "2026-12-16T12:00:00Z")

let tabs = try decoder.decode(BrowserTabsResponse.self, from: loadData(fixturesDir, "browser-tabs.json"))
precondition(tabs.tabs.count == 2 && tabs.tabs[0].active)

let workspace = try decoder.decode(DurableBrowserWorkspace.self, from: loadData(fixturesDir, "browser-workspace-legacy.json"))
precondition(workspace.version == 1 && workspace.favorites.count == 1 && workspace.openTabs.count == 1)

let runs = try decoder.decode(AgentRunPair.self, from: loadData(fixturesDir, "agent-run.json"))
precondition(runs.agentRun.status == "cancelled" && runs.automationRun.ownedTargets == ["TARGET_ALPHA"])

let events = try decoder.decode([CoreEvent].self, from: loadData(fixturesDir, "core-events.json"))
precondition(events.count == 5 && events[2].eventType == "tree:invalidated")

let conflict = try decoder.decode(ApiErrorBody.self, from: loadData(fixturesDir, "error-conflict.json"))
precondition(conflict.code == "conflict")

print("PASS: decoded all 7 shared host-contract fixtures in Swift")

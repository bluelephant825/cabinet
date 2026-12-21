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
    let id: String?
    let url: String
    let title: String
    let faviconUrl: String?
}

struct DurableBrowserWorkspace: Decodable {
    let version: Int
    let generation: Int?
    let windowId: String?
    let lastActiveItemId: String?
    let favorites: [DurableFavorite]
    let folders: [DurableFolder]
    let openTabs: [DurableOpenTab]
    let lastActiveUrl: String?
}

func loadData(_ dir: URL, _ file: String) throws -> Data {
    try Data(contentsOf: dir.appendingPathComponent(file))
}

/// Round-trip merge: Swift updates a known field (`lastActiveUrl`) while
/// preserving every unknown additive field, duplicate URL, item order, and
/// stripping ephemeral `tabId`/`targetId` values.
func roundTripWorkspacePreservingUnknownFields(_ data: Data, newLastActiveUrl: String) throws -> [String: Any] {
    guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        fatalError("workspace root must be a JSON object")
    }
    root["lastActiveUrl"] = newLastActiveUrl
    func stripArray(_ key: String) {
        if var arr = root[key] as? [[String: Any]] {
            arr = arr.map { item in
                var copy = item
                copy.removeValue(forKey: "tabId")
                copy.removeValue(forKey: "targetId")
                return copy
            }
            root[key] = arr
        }
    }
    stripArray("favorites")
    stripArray("openTabs")
    if var folders = root["folders"] as? [[String: Any]] {
        folders = folders.map { folder in
            var fCopy = folder
            if var items = fCopy["items"] as? [[String: Any]] {
                items = items.map { item in
                    var iCopy = item
                    iCopy.removeValue(forKey: "tabId")
                    iCopy.removeValue(forKey: "targetId")
                    return iCopy
                }
                fCopy["items"] = items
            }
            return fCopy
        }
        root["folders"] = folders
    }
    let outData = try JSONSerialization.data(withJSONObject: root)
    guard let decoded = try JSONSerialization.jsonObject(with: outData) as? [String: Any] else {
        fatalError("round-trip decode failed")
    }
    return decoded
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

let preP1 = try decoder.decode(DurableBrowserWorkspace.self, from: loadData(fixturesDir, "browser-workspace-pre-p1.json"))
precondition(preP1.version == 1 && preP1.openTabs.count == 2 && preP1.openTabs[0].id == nil)
precondition(preP1.openTabs[0].url == preP1.openTabs[1].url)

let futureData = try loadData(fixturesDir, "browser-workspace-future.json")
let future = try decoder.decode(DurableBrowserWorkspace.self, from: futureData)
precondition(future.version == 1 && future.generation == 4 && future.windowId == "win-stable-1")
precondition(future.lastActiveItemId == "tab-dup-2" && future.openTabs.count == 2)
precondition(future.openTabs[0].id == "tab-dup-1" && future.openTabs[1].id == "tab-dup-2")

let roundTripped = try roundTripWorkspacePreservingUnknownFields(futureData, newLastActiveUrl: "https://example.org/updated")
precondition(roundTripped["lastActiveUrl"] as? String == "https://example.org/updated")
precondition((roundTripped["futureWorkspaceMeta"] as? [String: Any])?["layoutMode"] as? String == "stacked")
let rtTabs = roundTripped["openTabs"] as! [[String: Any]]
precondition(rtTabs.count == 2)
precondition(rtTabs[0]["tabId"] == nil && rtTabs[0]["targetId"] == nil)
precondition(rtTabs[0]["futureScrollOffset"] as? Int == 120)
precondition(rtTabs[1]["futureScrollOffset"] as? Int == 9400)
let rtFavs = roundTripped["favorites"] as! [[String: Any]]
precondition(rtFavs[0]["tabId"] == nil && rtFavs[0]["targetId"] == nil)
precondition(rtFavs[0]["futureFavBadge"] as? String == "star")
let rtFolders = roundTripped["folders"] as! [[String: Any]]
precondition(rtFolders[0]["futureFolderColorToken"] as? String == "slate-5")

let runs = try decoder.decode(AgentRunPair.self, from: loadData(fixturesDir, "agent-run.json"))
precondition(runs.agentRun.status == "cancelled" && runs.automationRun.ownedTargets == ["TARGET_ALPHA"])

let events = try decoder.decode([CoreEvent].self, from: loadData(fixturesDir, "core-events.json"))
precondition(events.count == 5 && events[2].eventType == "tree:invalidated")

let conflict = try decoder.decode(ApiErrorBody.self, from: loadData(fixturesDir, "error-conflict.json"))
precondition(conflict.code == "conflict")

print("PASS: decoded all 9 shared host-contract fixtures and verified Swift unknown-field round-trip")

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { entityTypes, isEntityNode } from "../src/lib/llm-wiki/graph/entity-types";
import { ENTITY_OVERRIDES_PATH } from "../src/lib/llm-wiki/graph/entity-overrides";

const source = fs.readFileSync(new URL("../src/app/api/llm-wiki/graph/route.ts", import.meta.url), "utf8");
const script = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture() {
  const node = { id: "entity:california", name: "California", type: "entity", tags: [], summary: "" };
  const state = {
    denied: false, readOnly: false, enabled: true, saves: 0, guards: [] as string[],
    received: [] as unknown[], graph: { cabinetId: "cab", nodes: [node] },
  };
  class ReadOnlySourceError extends Error {}
  const modules: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/storage/path-utils": { DATA_DIR: "/isolated", resolveContentPath: () => "/isolated" },
    "@/lib/virtual-paths": { normalizeVirtualPath: (value: string) => value },
    "@/lib/llm-wiki/config": { readWikiCabinet: async () => ({ cabinetId: "cab", config: { enabled: state.enabled, paths: { wiki: "wiki" } } }) },
    "@/lib/llm-wiki/graph/store": { readWikiGraph: async () => state.graph },
    "@/lib/llm-wiki/graph/query": {},
    "@/lib/auth/request-gate": { requireApiAuth: async () => state.denied ? Response.json({ error: "Unauthorized" }, { status: 401 }) : null },
    "@/lib/knowledge-sources/store": {
      ReadOnlySourceError,
      assertWritablePath: async (path: string) => {
        state.guards.push(path);
        if (state.readOnly) throw new ReadOnlySourceError("Read-only source");
      },
    },
    "@/lib/api/stale-process-response": { staleProcessResponse: () => null },
    "@/lib/llm-wiki/graph/entity-types": { entityTypes, isEntityNode },
    "@/lib/llm-wiki/graph/entity-overrides": {
      ENTITY_OVERRIDES_PATH,
      saveEntityOverride: async (...args: unknown[]) => {
        state.saves++;
        state.received = args;
        return { nodes: [{ ...node, entityTypeOverride: args[3] ?? undefined }] };
      },
    },
  };
  const exports = {} as { PATCH: (req: { nextUrl: URL; body: ReadableStream<Uint8Array> | null }) => Promise<Response> };
  vm.runInNewContext(script, { exports, Buffer, Error, require: (key: string) => {
    assert.ok(key in modules, `unexpected route dependency: ${key}`);
    return modules[key];
  } });
  const patch = (body: unknown, path = "wiki/graph.json") => exports.PATCH({
    nextUrl: new URL(`http://localhost/api/llm-wiki/graph?path=${encodeURIComponent(path)}`),
    body: new Request("http://localhost", { method: "PATCH", body: JSON.stringify(body) }).body,
  });
  return { state, patch };
}

test("graph correction API authorizes writes, enforces both path guards, saves and resets", async () => {
  const { state, patch } = fixture();
  let res = await patch({ nodeId: "entity:california", entityType: "place" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).node.entityTypeOverride, "place");
  assert.deepEqual(state.guards, ["wiki/graph.json", ENTITY_OVERRIDES_PATH]);
  assert.equal(state.received[0], "/isolated");
  res = await patch({ nodeId: "entity:california", entityType: null });
  assert.equal(res.status, 200);
  assert.equal(state.received[3], null);
  assert.equal(state.saves, 2);
});

test("unauthenticated, read-only, disabled and out-of-root requests never save", async () => {
  for (const mode of ["denied", "readOnly", "disabled", "outside"] as const) {
    const { state, patch } = fixture();
    state.denied = mode === "denied";
    state.readOnly = mode === "readOnly";
    state.enabled = mode !== "disabled";
    const res = await patch({ nodeId: "entity:california", entityType: "place" }, mode === "outside" ? "../raw/graph.json" : undefined);
    assert.equal(res.status, mode === "denied" ? 401 : mode === "readOnly" ? 403 : 404);
    assert.equal(state.saves, 0);
  }
});

test("invalid types, non-entity nodes, missing nodes and oversized bodies never save", async () => {
  const { state, patch } = fixture();
  for (const entityType of ["animal", 1, {}, undefined]) {
    assert.equal((await patch({ nodeId: "entity:california", entityType })).status, 400);
  }
  assert.equal((await patch({ nodeId: "entity:missing", entityType: "place" })).status, 404);
  state.graph.nodes[0].type = "topic";
  assert.equal((await patch({ nodeId: "entity:california", entityType: "place" })).status, 400);
  assert.equal((await patch({ nodeId: "x".repeat(5000), entityType: "place" })).status, 413);
  state.graph.cabinetId = "another";
  assert.equal((await patch({ nodeId: "entity:california", entityType: "place" })).status, 409);
  assert.equal(state.saves, 0);
});

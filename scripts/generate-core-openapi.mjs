#!/usr/bin/env node
/**
 * OpenAPI-first contract generator for Cabinet's Rust core (`cabinetd`).
 *
 * 1. Runs `cabinetd --print-openapi` to emit `openapi/cabinet-core.openapi.json`.
 * 2. Translates `components.schemas` into strict TypeScript types at
 *    `src/lib/core/generated/types.ts` so frontend and server code share the
 *    exact wire contract without manual drift.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const openapiPath = path.join(root, "openapi", "cabinet-core.openapi.json");
const typesPath = path.join(root, "src", "lib", "core", "generated", "types.ts");

const rawJson = execFileSync(
  "cargo",
  ["run", "--quiet", "--offline", "-p", "cabinetd", "--", "--print-openapi"],
  { cwd: root, encoding: "utf8" },
).trim();

const spec = JSON.parse(rawJson);
fs.mkdirSync(path.dirname(openapiPath), { recursive: true });
fs.writeFileSync(openapiPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

function refName(ref) {
  const parts = String(ref).split("/");
  return parts[parts.length - 1];
}

function schemaToTs(schema, indent = "  ") {
  if (!schema || typeof schema !== "object") return "unknown";
  if (schema.$ref) return refName(schema.$ref);

  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((s) => schemaToTs(s, indent)).join(" | ");
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((s) => schemaToTs(s, indent)).join(" | ");
  }
  if (Array.isArray(schema.allOf)) {
    if (schema.allOf.length === 1) return schemaToTs(schema.allOf[0], indent);
    return schema.allOf.map((s) => schemaToTs(s, indent)).join(" & ");
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }

  // OpenAPI 3.1 nullable array types, e.g. ["string", "null"]
  if (Array.isArray(schema.type)) {
    return schema.type
      .map((t) => schemaToTs({ ...schema, type: t }, indent))
      .join(" | ");
  }

  switch (schema.type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const itemType = schemaToTs(schema.items, indent);
      return itemType.includes(" | ") ? `Array<${itemType}>` : `${itemType}[]`;
    }
    case "object": {
      const props = schema.properties ?? {};
      const required = new Set(schema.required ?? []);
      const entries = Object.entries(props);
      if (entries.length === 0) {
        return "Record<string, unknown>";
      }
      const nextIndent = `${indent}  `;
      const lines = entries.map(([key, propSchema]) => {
        const opt = required.has(key) ? "" : "?";
        const tsType = schemaToTs(propSchema, nextIndent);
        const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
          ? key
          : JSON.stringify(key);
        return `${indent}${safeKey}${opt}: ${tsType};`;
      });
      return `{\n${lines.join("\n")}\n${indent.slice(2)}}`;
    }
    default:
      return "unknown";
  }
}

const schemas = spec.components?.schemas ?? {};
const header = [
  "/* eslint-disable */",
  "// AUTO-GENERATED from openapi/cabinet-core.openapi.json by scripts/generate-core-openapi.mjs.",
  "// Do not edit manually; run `npm run core:openapi` after changing Rust core API schemas.",
  "",
];

const body = [];
for (const [name, schema] of Object.entries(schemas)) {
  if (schema.type === "object" && schema.properties) {
    body.push(`export interface ${name} ${schemaToTs(schema, "  ")}\n`);
  } else {
    body.push(`export type ${name} = ${schemaToTs(schema, "  ")};\n`);
  }
}

const pathKeys = Object.keys(spec.paths ?? {});
body.push(
  `export type CoreApiPath = ${pathKeys.map((p) => JSON.stringify(p)).join(" | ")};\n`,
);

fs.mkdirSync(path.dirname(typesPath), { recursive: true });
fs.writeFileSync(typesPath, `${header.join("\n")}\n${body.join("\n")}`, "utf8");

console.log(`Wrote ${path.relative(root, openapiPath)}`);
console.log(
  `Wrote ${path.relative(root, typesPath)} (${Object.keys(schemas).length} schemas, ${pathKeys.length} paths)`,
);

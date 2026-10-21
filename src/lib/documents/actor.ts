import { DocumentError } from "./errors";
import type { DocumentActor } from "./types";

export function validateActor(actor: DocumentActor | null | undefined): DocumentActor {
  if (actor === undefined) return { kind: "user" };
  if (actor !== null && actor.kind === "user") return actor;
  if (actor !== null && actor.kind === "agent" && typeof actor.id === "string" && actor.id) return actor;
  throw new DocumentError("invalid", "Malformed actor");
}

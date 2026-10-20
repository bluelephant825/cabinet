---
name: wiki-query
description: >-
  Answer questions from a Cabinet LLM Wiki by starting from wiki/index.md and
  wiki/concept-table.md, traversing wiki/graph.json neighborhoods and shortest
  typed paths, citing wiki pages and raw evidence, tracing superseded positions,
  and reporting gaps. Use whenever the user asks what their Wiki knows about a
  topic, what connects two topics, what contradicts a claim, or what they have
  changed their mind about.
---

# Query the Cabinet LLM Wiki

An answer that quietly blends general model knowledge with your Cabinet Wiki is
worse than no answer because the boundary cannot be checked.

## Core rule

Every claim in the main answer must come from a page under `wiki/` and cite that
page with `[[page-slug]]` (and `[Raw vN]` when quoting source evidence). Any
context from general knowledge that is not in `wiki/` must either be omitted or
placed under a separate `## Outside the Wiki` heading.

## Workflow

1. **Start from the maps, not a full-text sweep.** Read `wiki/index.md`,
   `wiki/concept-table.md`, and `wiki/overview.md` first to locate relevant
   concepts, entities, comparisons, and synthesis pages.
2. **Follow links and the knowledge graph (`wiki/graph.json`).**
   - **What do I know about X:** read the matching concept/entity page and its
     cited `wiki/sources/*.md` summaries. Surface any active disagreements
     (`> ⚠️ CONTRADICTION`) and source authority notes (`primary source`,
     `reported`, `self-reported`).
   - **What connects X and Y (`connects`):** trace the shortest typed chain
     between X and Y in `wiki/graph.json` (`builds_on`, `contradicts`,
     `part_of`, `exemplifies`, `cites`, `links_to`) and explain each intermediate
     page and its supporting quote rather than guessing an association.
   - **What have I changed my mind about:** scan `wiki/concepts/` and
     `wiki/synthesis/` for superseded claims (`~~...~~ Superseded YYYY-MM-DD:`)
     and dated contradiction blocks. Report `Was`, `Now`, `What moved it`, and
     `Still unresolved`.
   - **What contradicts this:** check both `contradicts` edges in
     `wiki/graph.json` and `## Contradictions / qualifications` sections in
     relevant pages.
3. **Never pad an empty result.** If the Wiki has no coverage of the topic,
   say so in one sentence and stop.

## Output format

Write plain, direct prose with inline `[[page]]` citations, then end every
response with:

```text
Read: [[page-1]], [[page-2]]
Not covered: <specific part of the question not answered by the Wiki, or "none">
```

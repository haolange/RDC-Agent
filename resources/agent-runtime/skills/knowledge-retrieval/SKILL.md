---
name: knowledge-retrieval
description: Search, read, and compile scoped Knowledge into a sourced Brief or Pack without writing or promoting cards.
---

# Knowledge Retrieval

Use this skill for Knowledge retrieval that is larger than a single deterministic lookup: multi-lane search, conflict synthesis, similar-case disambiguation, and historical evolution.

1. Search first with `knowledge_search` across the six markdown-first lanes: Identity/Path, Scope/Metadata, Lexical, Structural, Relation/Graph, Temporal/Version. Multiword text queries require all terms to match. If an over-specific query has no hits, try separate short object, symptom or domain terms and synonyms, or browse when appropriate; record the searched scope rather than treating one empty query as absence from the corpus.
2. Read the versioned preview or relevant sections first and the full card when needed. For `knowledge_read`, an unversioned first read must use `mode: summary`; section, range and full require the current `contentHash` from search or summary. Use the returned headings and line count to select source ranges. If the version changed, search or read the summary again. Follow pagination with the returned index revision. Declared images include scoped `read_image` arguments; pixels remain unobserved until that call succeeds.
3. Read only the cards needed to answer the question. Cite `cardId` and `contentHash` for every used card.
4. Compile a sourced Brief or Pack with match reasons and lane hits.
5. When no card covers the same symptom on the same platform (API, driver or device), continue in the same delegation with $knowledge-research: search the web for known issues of this symptom on the current API, driver or device.
6. Return the source versions, applicability, counterexamples and concrete checks that distinguish the relevant mechanisms. Do not dump the full retrieval transcript.

Use `subagent_report` only for meaningful progress, a blocker, or a required decision within the assigned scope. Do not send routine heartbeats or expand authority through messages. Finish with the structured result and evidence references.

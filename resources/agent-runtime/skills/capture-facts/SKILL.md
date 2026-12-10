---
name: capture-facts
description: Record observed capture facts as Evidence and World State without promoting inferences.
---

# Capture Facts

Use this skill to write what the capture actually shows.

1. Write `EvidenceRecord` entries bound to a resolvable `worldStateId`, with source, parameters and content hashes (order and identity: `$artifact-provenance`).
2. `observed` is for direct tool or visual observations; inferences stay `inferred` or `derived`.
3. Cite prior artifacts through `investigation_read` / `session://` rather than pasting raw dumps into Claims.

By mission:

- Debugger: the First Bad Event is an `observed` Evidence naming the earliest diverging event or pixel (`$debugger-causal-method`).
- Analyzer: these facts are the Observed layer of `$analyzer-architecture-method`; engine, material and RenderGraph names belong to Authoring.
- Optimizer: record baseline timing, present and environment facts before any mutation; qualification follows `$optimization-experiment`.

Report Knowledge retrieval `unavailable` / `stale` as it is.

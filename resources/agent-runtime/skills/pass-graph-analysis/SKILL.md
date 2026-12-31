---
name: pass-graph-analysis
description: Explain how passes are ordered, fed and consumed from the computed render graph, and settle what the graph leaves open.
---

# Pass Graph Analysis

Use this skill to explain how passes are ordered, fed, and consumed.

1. Start from the computed graph. `event.list_passes` gives each pass with the `basis` of its boundary and the origin of its name; `graph.get_render_graph` gives the edges, `inputs_from_before_frame` and `unread_outputs`. Do not derive passes or edges again from event lists. If the granted material lacks the graph, name the operation and its range in `unresolved`.
2. Keep the strength each item came with (`certainty`, layers in `$analyzer-architecture-method`). An `inferred` edge is a dependency that may exist: before a conclusion rests on it, ask for the check that decides it, such as the pipeline state at that event, or the same region read before and after it.
3. A generated name (`name_source=generated`) or a pass bounded by `dispatch_run` or `transfer_run` is a grouping, not something the author named. Semantic labels are Authoring; unnamed parts stay in an explicit Unknown Frontier.
4. An unread output is a lead, not waste: `frame_end` content may be presented, read back or used by the next frame, and `inputs_from_before_frame` usually marks temporal history. Look for the counterpart before calling a pass redundant.
5. Value dependencies inside an edge follow `$resource-versioning`.
6. For Analyzer, the graph feeds the Architecture Model. For Optimizer, pass cost is an input to Cost / Limiter / Mechanism in `$optimization-experiment`.

Knowledge may supply similar-case patterns to check; it is not capture evidence.

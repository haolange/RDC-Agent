---
name: cross-capture-alignment
description: Align facts across captures on explicit scope axes without over-generalizing.
---

# Cross Capture Alignment

Use this skill when two or more captures must be compared.

1. State the shared question and the scope axes that must match (API, GPU, pass, resolution, quality). Align only axes with evidence in both captures.
2. For two captures of the same scene, start from the `capture_compare` result. It aligns passes, actions, resources, bindings, shaders and state, and lists what differs in execution order. Check each alignment's `basis`: `marker` and `structure` are strong, `attachments` weaker, and `order` only a guess to confirm before a conclusion rests on it. `left` is the current replay and `right` the named input. State was fully compared only when `coverage.states_compared` equals `with_state`; raise `max_state_events` when it does not.
3. Read the differences for what they are. The first one in the frame is not automatically the cause, and one cause can surface as many. Buffer and texture contents are not compared: `identical` structure with a different image points to data, so compare the same region or constants on both sides.
4. Differences that explain each other belong to one candidate. Rank candidates by whether they can reach the symptom through `graph.trace_provenance`, then hand them on as hypotheses with the check that separates them.
5. Each capture keeps its own World State. Write differences as scoped Claims with unknowns explicit, and keep aligned facts on their original layers.
6. A conclusion covers only the axes it was observed on; one GPU does not stand for its family. Knowledge is retrieval only, and an imported case's historical `fixed` status is a lead, not verification.
7. For Analyzer, this is Traceability: answer the user's target path across events, resources and passes. For Optimizer, compare only after baseline qualification (`$optimization-experiment`); events of two captures have to be paired explicitly.

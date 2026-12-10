---
name: cross-capture-alignment
description: Align facts across captures on explicit scope axes without over-generalizing.
---

# Cross Capture Alignment

Use this skill when two or more captures must be compared.

1. State the shared question and the scope axes that must match (API, GPU, pass, resolution, quality). Align only axes with evidence in both captures.
2. Each capture keeps its own World State. Compare saved facts, write differences as scoped Claims with unknowns explicit, and keep aligned facts on their original layers.
3. A conclusion covers only the axes it was observed on; one GPU does not stand for its family. Knowledge is retrieval only, and an imported case's historical `fixed` status is a lead, not verification.
4. For Analyzer, this is Traceability: answer the user's target path across events, resources and passes. For Optimizer, compare only after baseline qualification (`$optimization-experiment`).

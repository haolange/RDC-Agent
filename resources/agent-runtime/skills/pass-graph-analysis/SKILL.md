---
name: pass-graph-analysis
description: Reconstruct pass graphs from capture structure and keep observed names separate from inferred ones.
---

# Pass Graph Analysis

Use this skill to explain how passes are ordered, fed, and consumed.

1. Build the graph from structural evidence: event order, outputs and attachments. Pass names come from the capture (markers, debug names); where they are missing, keep the main graph and list the unnamed parts in an explicit Unknown Frontier.
2. Directly seen draws are Observed, a deterministic reconstruction from the capture is Reconstructed, and semantic labels are Authoring (layers: `$analyzer-architecture-method`).
3. Link producer and consumer resources with resolvable artifact refs; value-dependency edges follow `$resource-versioning`.
4. For Analyzer, this is Pass Reconstruction and feeds the Architecture Model. For Optimizer, pass cost is an input to Cost / Limiter / Mechanism in `$optimization-experiment`.

Knowledge may supply similar-case patterns to check; it is not capture evidence.

---
name: shader-ir-analysis
description: Analyze shader source or IR from hashed artifacts without promoting derived notes to observed facts.
---

# Shader IR Analysis

Use this skill for HLSL, SPIR-V, or other shader IR inspection.

1. Read the shader or IR through `artifact_read` / `read_file`, record a content hash, and anchor findings to stable ids or source ranges. Keep large diffs in artifacts, not in Claim text.
2. Bind conclusions to the current World State; a mutation makes earlier shader evidence stale.
3. Layer by analysis depth (layers: `$analyzer-architecture-method`): L0 Exact Binary, L1 Normalized IR and L2 Dataflow / CFG are Reconstructed; L3 Semantic Block and L4 Engine / Material Hypothesis are Authoring.
4. Cluster frequent shaders by hash or normalized IR, not by guessed material names.

Numeric IDs belong to the representation that defines them. An assembler may legally renumber source IDs. A SPIR-V header's `id_bound` concerns IDs in the assembled module, not the maximum numeric ID in the source text; a source-ID threshold requires an actually established preservation contract or mapping. A source comment is not a binary header, and a valid header alone is not full instruction or semantic validation. Keep exact submitted build-input bytes and target-resource provenance separate from native shader readback or device code; preserve unavailable mapping and validation as unknown rather than inventing either success or failure.

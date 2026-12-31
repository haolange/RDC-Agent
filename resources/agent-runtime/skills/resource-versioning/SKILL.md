---
name: resource-versioning
description: Follow a resource through its computed versions, producers and consumers, and qualify what a version proves about values.
---

# Resource Versioning

Use this skill to follow a resource across writes and reads.

1. Start from `graph.get_resource_versions`: without a resource it lists every written resource's lifetime, with one it lists each version's writer, readers and `outcome`. Version 0 is the content from before the frame. Use `granularity=subresource` for mip chains, arrays, cube faces and atlases, where whole-resource versions merge independent work.
2. Read `previous_content` before claiming an overwrite: `replaced` ends the old content, `loaded` keeps it, `may_persist` means the write may have covered only part, so older versions still compete as the source of a pixel.
3. Identify the World State that owns the version; versions from different World States are not mixed. After a mutation, earlier Evidence is `stale` unless an Experiment restored the baseline. Version records with `supersedes` instead of overwriting.
4. For Analyzer, producer / consumer topology keeps the layer its `certainty` supports (`$analyzer-architecture-method`).

A version edge says that content could flow from one pass to another. It does not say that a particular pixel's value did. When a claim needs that value dependency, `graph.trace_provenance` with the `pixel` limits the first step to the events that wrote it; earlier steps are still whole resources. Confirm the remaining steps by reading the relevant region before and after the producing event. Where an edge is `inferred`, or the interval, subresource or write status stays open, retain the competing explanations and qualify the edge. Preserve contrary observations for independent review.

In `resource.get_usage`, each usage classification concerns the requested resource; the row's color/depth attachments describe that event's outputs and may be different resources. A recorded shader-resource read remains a recorded read when the output attachment differs, but it does not by itself prove a particular pixel's value or an uninterrupted producer-to-consumer dependency.

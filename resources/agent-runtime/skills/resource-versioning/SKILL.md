---
name: resource-versioning
description: Trace resource producers, consumers, and versions across the current World State.
---

# Resource Versioning

Use this skill to follow a resource across creates, writes, and binds.

1. Identify the resource and the World State that owns the current version; versions from different World States are not mixed.
2. Record producer and consumer events with artifact refs and hashes, and version records with `supersedes` instead of overwriting.
3. After a mutation, earlier Evidence is `stale` unless an Experiment restored the baseline.
4. For Analyzer, producer / consumer topology is Reconstructed (layers: `$analyzer-architecture-method`).

When a claim requires a direct value dependency between a producer and consumer, inspect the actual usage history for that resource over the intervening event interval, including the relevant subresource or region when observable. Follow pagination and truncation; consider writes, clears, copies, discards and aliasing where the available records expose them. A later write can change the version without proving that every pixel was overwritten. If the interval, subresource, or write status is incomplete or binding-only, retain the competing explanations and qualify the edge. Resource identity, endpoint bindings and event order alone do not establish an uninterrupted value dependency. Preserve the relevant history, including contrary observations, for independent review.

In `rd.resource.get_usage`, each usage classification concerns the requested resource; the row's color/depth attachments describe that event's outputs and may be different resources. A recorded shader-resource read remains a recorded read when the output attachment differs, but it does not by itself prove a particular pixel's value or an uninterrupted producer-to-consumer dependency.

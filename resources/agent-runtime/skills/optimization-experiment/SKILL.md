---
name: optimization-experiment
description: Run cost experiments with a real intervention, exclusive World State, and verified rollback.
---

# Optimization Experiment

Use this skill to change cost under an explicit correctness constraint.

1. Name the cost, the constraint that must not regress, and the measurement. Qualify the baseline and the noise floor first; a delta below the noise floor is not a gain.
   If full-frame timing is unavailable, keep end-to-end gain unverified and do not repeat the failed measurement. Other permitted event-level timings or counters can still support a bounded diagnosis once their scope, sampling and noise are recorded; they are not a frame baseline and do not relax the steps below.
2. Write Frame Breakdown, then Cost / Limiter / Mechanism as separate Claims. The slowest pass is not automatically the root bottleneck.
3. Choose one action class before mutating: Ablation (diagnostic, not a shipping optimization), Equivalent (semantics-preserving), or Trade-off (explicit quality or scope concession).
4. Before mutating, write an `ExperimentRecord` with a real intervention (`intervention.type != none`), exclusive World State and a rollback plan: without them there is no baseline to compare against or return to.
5. Run the intervention through the RDC-Tool CLI with Replay Benchmark protocol `A-B-A` (`ABABAB` when the plan requires it); the repeated A separates the intervention from drift. Record metrics and visual before / after / diff, and check visual and numerical regression before claiming a gain.
6. Roll back and verify the restored baseline with Evidence. Baseline, intervention, variant, rollback and restored receipts together make the experiment; with one missing it does not qualify.
7. Causal and counterfactual Claims cite this Experiment. Debugger writes its counterfactual through `$debugger-causal-method` after rollback verify; an Optimizer recommendation stays `optimization_recommendation` on the same Experiment.

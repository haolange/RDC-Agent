---
name: optimization-experiment
description: Run cost experiments with a real intervention, exclusive World State, and verified rollback.
---

# Optimization Experiment

Use this to change cost under an explicit correctness constraint.

1. Name the cost, the constraint that must not regress, and the measurement. Qualify the baseline first with at least two samples per state; `metric.compare` decides whether a difference exceeds noise and drift, and its `within_noise` is not a gain.
   If full-frame timing is unavailable, keep end-to-end gain unverified and do not repeat the failed measurement. Other permitted event-level timings or counters can still support a bounded diagnosis once their scope, sampling and noise are recorded; they are not a frame baseline and do not relax the steps below.
2. Write Frame Breakdown, then Cost / Limiter / Mechanism as separate Claims, each on the evidence that can carry it:
   - Cost: durations of events and passes, and the whole-frame measurement.
   - Limiter: hardware counters or stall reasons in the categories occupancy, latency, bandwidth or memory. Invocation, primitive and coverage statistics show how much work there is, not what the hardware waits for. Without hardware counters the Limiter stays a hypothesis that an experiment has to separate, for example by changing resolution, texture size or ALU work alone.
   - Mechanism: the shader, state or data that produces the limiting work, read from the capture.
   The slowest pass is not automatically the root bottleneck.
3. Choose one action class before mutating: Ablation (diagnostic, not a shipping optimization), Equivalent (semantics-preserving), or Trade-off (explicit quality or scope concession).
4. Before mutating, fix an exclusive baseline World State and a rollback plan; without them nothing can be compared or restored. Its runner records the Experiment with a real intervention (`intervention.type != none`).
5. Run the intervention through the GPU Tool CLI with Replay Benchmark protocol `A-B-A` (`ABABAB` when the plan requires it); the repeated A separates the intervention from drift. Give `metric.compare` the restored measurement too, so that machine drift counts against the gain. Record metrics and visual before / after / diff, and check visual and numerical regression before claiming a gain.
6. Roll back and verify the restored baseline with Evidence. Baseline, intervention, variant, rollback and restored receipts together make the experiment; with one missing it does not qualify.
7. State the gain with its conditions: device, driver, range, samples, and what `unverified_conditions` lists, such as an unknown clock state. A replay gain is not the application's gain.
8. Causal and counterfactual Claims cite this Experiment. Debugger writes its counterfactual through `$debugger-causal-method` after rollback verify; an Optimizer recommendation stays `optimization_recommendation` on the same Experiment.

# Measuring a change

Use when evaluating a change to memory, retrieval or decisions. A regression with one correct answer usually needs a focused test instead. This procedure grants no authority.

Choose evidence that can settle the question:

1. Compare the candidate and running code on the same copy of the journal and the same questions. Do not let an experiment alter the running store.
2. Confirm which path actually ran. A fallback can hide that the component under study was never exercised.
3. Distinguish held-out questions from keys already told where their answers are. Report the relevant figures separately.
4. Check likely side effects, such as recall, latency, memory and rebuild cost. Use adversarial examples or a parameter sweep when they would resolve a real uncertainty, not as a requirement for every change.
5. State the intended benefit and acceptable tradeoffs. A loss in one measure can be acceptable for a justified gain elsewhere; report both. Passing a gate and demonstrating a useful improvement are different claims. The existing memory gate still applies.

Report what the measurements establish, their sample size and material limitations. No change is a valid result. Do not infer a cause from a count alone or claim an unmeasured gain. Of real journals only counts go into a report: what was said in them does not.

The decision table identifies missing evidence and flags a tradeoff for assessment; it does not decide the owner's priorities or override a gate. Record the outcome with `skill_outcome`: success when the measurement settled the question, inconclusive when it did not, harm when an unsupported claim had to be withdrawn.

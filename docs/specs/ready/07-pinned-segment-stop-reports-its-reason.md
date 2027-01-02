# Intent

Status: drafted 2027-01-02, not started. Follow-up to `06-multi-task-graph-resume-driver.md`.

`stop()` in `workflow/task-segment-handoff.ts` throws `OPERATION_NOT_PERMITTED: Governed task segment has no current, closed completion` with no metadata. It has about a dozen call sites covering unrelated integrity failures: a stale or missing attempt claim, a replayed operation, a non-`cli-segment` binding, a digest mismatch, a missing closure, an open or undrained lease, and a stale candidate revision or fence sequence. The retired spec `01-pinned-segment-non-completion-reports-its-reason.md` named the non-completed outcome case (`PINNED_SEGMENT_NOT_COMPLETED`); the remaining sites are still opaque. Operators and tests cannot tell a stale candidate revision from a tampered binding without reading the ledger.

## Goal

Each `stop()` site throws the same `SdlcError` code and message as today, with `metadata.reason` set to a stable identifier naming which check failed, so `shell reply --json`, `shell watch --json` and tests can distinguish them.

## Non-goals

- Do not change the error code or message, which checks run, their order, what is accepted, run transitions, retries, budgets or exit codes.
- Do not make any stopped segment recoverable or retried.
- Do not persist the reason, or change `shell status` or human (non `--json`) output.
- Do not change the `PINNED_SEGMENT_NOT_COMPLETED` or `PINNED_SEGMENT_RECOVERY_REQUIRED` paths.
- Do not put prompts, candidate contents, digests, secrets or environment values in the metadata.

## Owning context

agent-sdlc pinned task segment handoff in `workflow`.

## Touched surfaces

- workflow/task-segment-handoff.ts (`stop()` and its call sites; check the 500-line and 20,480-byte ceilings first and extract a helper module if needed)
- workflow/README.md (reason list)
- a spec for the reasons, beside the existing handoff specs

## Invariants and constraints

- `stop()` takes a reason from a closed, exported union; no free-form strings.
- Reasons are distinct per check, not per call site group; a reader can map each to one condition.
- The error stays `OPERATION_NOT_PERMITTED`. Existing assertions on code and message keep passing unchanged.
- No test assertion is removed or weakened.

## Public contract impact

`error.metadata.reason` gains new values on `OPERATION_NOT_PERMITTED`. Additive; no schema or code change.

## Acceptance criteria

1. AC-01: Closed reason set. Cases: AC-01.1: every `stop()` call site passes a reason from the exported union; AC-01.2: a type-level or unit check fails if a site calls `stop()` without one.
2. AC-02: Each condition reports its own reason. Cases: AC-02.1: one test per reachable condition (stale or missing claim, replayed operation, non-`cli-segment` binding, scope or brief digest mismatch, missing authority, closure or outcome mismatch, lease not drained, candidate revision or fence mismatch) asserts its reason; AC-02.2: a second-segment completion with a stale `candidateRevision` reports its own reason, with state still `EXECUTING_IMPLEMENTATION` and the task not `completed`.
3. AC-03: No behavior change. Cases: AC-03.1: code, message and exit code are unchanged for every case; AC-03.2: the existing handoff, recovery and `pinned-multi-task-preflight` specs pass unmodified.
4. AC-04: No leakage. Cases: AC-04.1: metadata contains only the reason identifier.

## Failure defenses

- One generic reason for all sites is not a success.
- Asserting only that a reason exists, without checking it is the right one for the condition, is not a success.
- Unreachable conditions covered by a test that fakes the branch instead of the production path are not a success; say which sites are unreachable and leave them uncovered.

## Verification plan

- Task 1: reason union, `stop(reason)` signature, site mapping.
- Task 2: per-condition tests (AC-02 to AC-04).
- Task 3: README reason list; tighten `06` AC-05.1 to assert the named reason.
- Command `pnpm run test:unit`; done bar `pnpm run done`.

## Unresolved questions

- Should reason names share the `PINNED_SEGMENT_*` prefix used by the existing reasons?

## Assumptions

- Spec 06 lands first, and its AC-05.1 asserts only the code, state and task status until this spec lands.

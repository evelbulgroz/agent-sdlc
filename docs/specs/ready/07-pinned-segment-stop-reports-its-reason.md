# Intent

Status: implemented 2027-01-02 in `workflow/task-segment-handoff.ts`, `workflow/task-segment-handoff-reasons.spec.mjs` and the tightened assertions. Follow-up to `retired/06-multi-task-graph-resume-driver.md`.

`stop()` in `workflow/task-segment-handoff.ts` throws `OPERATION_NOT_PERMITTED: Governed task segment has no current, closed completion` with no metadata. It has 12 call sites that together cover about 35 unrelated integrity conditions: a stale or missing attempt claim, a replayed operation, a non-`cli-segment` binding, a changed basis digest, a missing closure, an undrained lease, a stale candidate revision and more. The retired spec `01-pinned-segment-non-completion-reports-its-reason.md` named the non-completed outcome case (`PINNED_SEGMENT_NOT_COMPLETED`); the rest are still opaque. Operators and tests cannot tell a stale candidate revision from a tampered binding without reading the ledger.

## Goal

Each `stop()` condition throws the same `SdlcError` code and message as today, with `metadata.reason` set to a stable identifier from the reason table below. Errors that escape `executePinnedTaskSegment` carry the reason to `shell reply --json`, `shell watch --json` and tests. Conditions inside bridge callbacks and `assertBasis()` carry it in the thrown error only (see Visibility).

## Non-goals

- Do not change the error code or message, which checks run, their order, what is accepted, run transitions, retries, budgets or exit codes.
- Do not make any stopped segment recoverable or retried.
- Do not persist the reason, or change `shell status` or human (non `--json`) output.
- Do not change the `PINNED_SEGMENT_NOT_COMPLETED`, `PINNED_SEGMENT_DENIED`, `PINNED_SEGMENT_RECOVERED` or `PINNED_SEGMENT_RECOVERY_REQUIRED` paths, and do not reuse those names.
- Do not put prompts, candidate contents, digests, secrets or environment values in the metadata.

## Owning context

agent-sdlc pinned task segment handoff in `workflow`.

## Touched surfaces

- workflow/task-segment-handoff.ts (`stop(reason)` and its call sites; 187 lines and 10,327 bytes today, so no helper module is needed; the exported union may live in the same file)
- workflow/README.md (reason list; `cli/README.md` is 10 bytes under its byte limit, so do not add there)
- workflow/task-segment-handoff-outcome.spec.mjs: the AC-04.1/AC-04.2 test (line 74) and the AC-04.3 test (line 81) assert `deepEqual({ ...metadata }, {})`. This is an intended contract change: replace `{}` with the exact `{ reason: '<name>' }` from the table. Every other assertion in the file stays unmodified.
- a new spec for the remaining reasons, beside the existing handoff specs
- workflow/pinned-multi-task-resume.spec.mjs (tighten AC-05.1 to assert the reason)

## Reason table

All names carry the `PINNED_SEGMENT_` prefix (omitted below). Line numbers refer to `task-segment-handoff.ts` today.

| Reason | Condition | Site |
|---|---|---|
| `CLAIM_MISSING` | no implementation attempt claim for the task | 65 |
| `CLAIM_ATTEMPT_MISMATCH` | latest claim belongs to another attempt | 65 |
| `CLAIM_REVISION_STALE` | claim's runtime revision differs from the snapshot | 65 |
| `TRANSPORT_NOT_CLI_SEGMENT` | registered binding transport is not `cli-segment` | 70 |
| `OPERATION_REPLAYED` | an event with this operation's causal id already exists | 70, 101 |
| `INTENT_TRANSACTION_OPEN` | store is already in a transaction when the intent is written | 98 |
| `INTENT_SYNC_MODE_UNSAFE` | SQLite `synchronous` is not FULL or EXTRA | 98 |
| `BASIS_BINDING_CHANGED` | registration digest differs from the payload | 94 |
| `BASIS_CLAIM_CHANGED` | re-read claim differs from the first | 94 |
| `BASIS_SCOPE_CHANGED` | scope digest differs | 95 |
| `BASIS_BRIEF_CHANGED` | task brief digest differs | 95 |
| `INTENT_EVENT_MISMATCH` | recorded intent event does not match | 123 |
| `AUTHORITY_NOT_USED` | the segment ran without consuming its authority | 121, 128, 160 |
| `PROPOSAL_MISSING` | the outcome carries no proposal | 160 |
| `EVIDENCE_MISMATCH` | recorded evidence is missing, differs from the returned evidence, or the recorded `reason` is not `completed` | 166-167 |
| `SEGMENT_IDENTITY_MISMATCH` | transport, run, task, operation or attempt differs | 167-168 |
| `CANDIDATE_REVISION_STALE` | outcome `candidateRevision` differs from the lease's initial revision | 169 |
| `ROUTE_MISMATCH` | requested or actual route, vendor, model or model coverage is wrong | 170-171 |
| `USAGE_INVALID` | usage is not complete, estimate exceeds the reservation, or a financial hold remains | 172-173 |
| `CLOSURE_INVALID` | not quiescent, no closure, no start time, or bad process digest | 173-174 |
| `LEASE_NOT_DRAINED` | the local lease is missing or not `drained` | 176 |
| `LEASE_DIGEST_MISMATCH` | lease digest differs from the payload | 176 |
| `ACKNOWLEDGEMENT_MISMATCH` | drain acknowledgement differs from the outcome's closure | 177 |
| `FINAL_REVISION_MISMATCH` | published candidate differs from the acknowledged final revision | 179 |
| `FENCE_SEQUENCE_MISMATCH` | candidate sequence plus one differs from the fence sequence | 180 |

`CANDIDATE_REVISION_STALE` (lease initial revision) and `FINAL_REVISION_MISMATCH` (published candidate against the drain acknowledgement) are separate checks and stay separate reasons.

## Invariants and constraints

- `stop()` takes a required reason typed as a closed, exported union; no free-form strings.
- One reason per row of the table; a reader can map each reason to one group of conditions, and each group shares one failure meaning.
- The error stays `OPERATION_NOT_PERMITTED`. Existing assertions on code and message keep passing unchanged.
- The only existing assertions that change are the two `{}` metadata assertions named under Touched surfaces, and they become stricter.
- No test assertion is removed or weakened.

## Visibility

- The reason reaches `shell reply --json` only for errors that escape `executePinnedTaskSegment`.
- `AUTHORITY_NOT_USED` at lines 121, 128 and 160 and `INTENT_EVENT_MISMATCH` (line 123) run inside bridge callbacks; the governor catches those errors and the caller sees `PINNED_SEGMENT_NOT_COMPLETED`. Test them by calling `bridge.connect` directly.
- `assertBasis()` inside `authorizeTask` is swallowed by its own `catch { return false; }`, so the `BASIS_*` reasons are visible only in the thrown error from the inner transaction call sites, not through the governor.
- The reason is not persisted. Once a lease exists, a later `shell watch` takes the recovery path, so the reason appears only on the command that failed.

## Public contract impact

`error.metadata.reason` gains new values on `OPERATION_NOT_PERMITTED`. Additive; no schema or code change, except the two handoff assertions tightened above.

## Acceptance criteria

1. AC-01: Closed reason set. Cases: AC-01.1: every `stop()` call passes a reason from the exported union; AC-01.2: `stop()` requires its reason parameter, so a missing reason is a compile error caught by `pnpm run typecheck`.
2. AC-02: Each reachable condition reports its own reason. Cases: AC-02.1: one test per reachable reason in the table asserts `metadata.reason` equals its name; AC-02.2: a second-segment completion with a stale `candidateRevision` reports `PINNED_SEGMENT_CANDIDATE_REVISION_STALE`, with state still `EXECUTING_IMPLEMENTATION` and the task not `completed`, asserted on `hops[0]` because the second hop goes through recovery.
3. AC-03: No other behavior change. Cases: AC-03.1: code, message and exit code are unchanged for every case; AC-03.2: the existing handoff, recovery and `pinned-multi-task-preflight` specs pass, apart from the two `{}` assertions changed to `{ reason }`.
4. AC-04: No leakage. Cases: AC-04.1: metadata contains only the `reason` key.

## Reachability rule

A fake governor driving the real `executePinnedTaskSegment` counts as the production path, as in the existing handoff specs. Changing the store, the lease files or the host profile (`.agents/sdlc-host.json`) between steps is allowed when the test does it through the real store or lease API or by rewriting the real file. Faking the branch itself does not count. Not reachable this way, so named and left uncovered: `INTENT_TRANSACTION_OPEN` and `INTENT_SYNC_MODE_UNSAFE` (candidate publication throws its own error first) and `BASIS_BINDING_CHANGED`, `BASIS_CLAIM_CHANGED` and `BASIS_BRIEF_CHANGED` (earlier reads throw their own errors first). `BASIS_SCOPE_CHANGED` is covered by rewriting `policy.secretPaths` in the host profile. `EVIDENCE_MISMATCH` also covers a non-`completed` recorded reason, so that check now runs before the identity and revision checks; it changes no accept or reject result.

## Failure defenses

- One generic reason for all sites is not a success.
- Asserting only that a reason exists, without checking it is the right one for the condition, is not a success.
- A test that fakes the branch instead of the production path is not a success.

## Verification plan

- Task 1: reason union, `stop(reason)` signature, site mapping per the table.
- Task 2: update the two `{}` assertions; per-reason tests (AC-02 to AC-04); list unreachable reasons.
- Task 3: README reason list; tighten the spec 06 AC-05.1 assertion in `workflow/pinned-multi-task-resume.spec.mjs` to the named reason on `hops[0]`.
- Command `pnpm run test:unit`; done bar `pnpm run done`.

## Assumptions

- Spec 06 has landed and is retired; its AC-05.1 asserts only code, state and task status until this spec lands.
- Reason names use the `PINNED_SEGMENT_*` prefix, matching the existing reasons.

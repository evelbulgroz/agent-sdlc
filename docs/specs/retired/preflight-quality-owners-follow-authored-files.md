# Intent

Status: retired 2026-12-31 (implemented on `3a13511`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

Run `2026-12-31-01-conditioning-use-case-contract-2` reached a slice checkpoint whose canonical preflight failed on a jscpd clone. The finding had `classification` `quality_failure`, no `path`, and no `file`. Its `targetPaths` listed the changed files, including files authored by earlier tasks, plus the package directory. `correctionOwners` treats a finding with no `path` or `file` as having no paths, and a slice checkpoint only admits tasks in that slice. The repair card could name only the last task, so the answer could not edit the cloned files.

## Goal

A slice-checkpoint `quality_failure` with no `path` and no `file` selects correction owners from the whole plan. A task is an owner when one of its `authoredPaths` strings equals a `targetPaths` entry. Equality is the raw string. A directory, a trailing slash, a leading `./`, and an absolute path do not match a relative authored path, and `pathPrefixes` is not a match path for these entries. A partial match is accepted: every equal entry selects its task, and an entry that equals nothing adds no task. When no finding has a string `path` or `file`, and no usable entry matches, the owners fall back to the tasks in the checkpoint slice, which is today's result for a pathless finding. Several pathless `quality_failure` findings contribute the union of their `targetPaths`. A string `path` or `file` still selects inside the checkpoint slice by the current `authoredPaths` and `pathPrefixes` rule, and `targetPaths` on that same finding are ignored. A pathless finding beside it still contributes its `targetPaths` when its classification is `quality_failure`. Any other classification contributes none. The interrupt binding then adds the existing dependent-task closure. An approve-correction answer can name an earlier owner and an edit path that task authors. That edit path must also sit inside the run authorization.

## Non-goals

- Do not parse a jscpd message or any other prose to recover a path. The fitness-app quality printer slices a finding message at 120 characters, and that line is not an owner source.
- Do not edit the fitness-app repository, `tools/quality/scripts/quality-context.mjs`, or a quality baseline.
- Do not change owner selection for a string `path` or a string `file`. That selection stays inside the current slice, including its no-match fallback to the slice tasks. A pathless `quality_failure` in the same batch still adds its own `targetPaths` matches.
- Do not change a checkpoint whose kind is `final`. A final checkpoint does not read `targetPaths`.
- Do not change the single-task preflight repair card, `allowedActions`, refute, confirm, or stop.
- Do not export `correctionOwners`. Do not invent a current revision for a task that has none.
- Do not raise a review budget or a feasibility ceiling.

## Owning context

workflow

## Touched surfaces

- workflow/quality-interrupt.ts
- workflow/quality-preflight-owners.spec.mjs

## Invariants and constraints

- The proof starts from `taskQualityFixture` and passes `blockQualityCheckpoint` one plan of four tasks. `early-task` in slice `early` authors `src/create.ts` and `dependsOn` nobody. `mid-task` in slice `mid` authors `src/update.ts` and `dependsOn` `early-task`. `late-task` in slice `late` authors `src/summary.ts` and `dependsOn` `mid-task`. `bystander-task` in slice `side` authors `src/other.ts` and `dependsOn` nobody. Every task has `pathPrefixes` `src`. Slice `dependsOn` names predecessors: `early` depends on nobody, `mid` depends on `early`, `late` depends on `mid`, and `side` depends on nobody. `predecessorSliceIds` walks that chain, so the predecessors of `late` are `mid` and `early`. `integrationOrder` is `early-task`, `mid-task`, `late-task`, `bystander-task`. The checkpoint kind is `slice`, and `ownerId` is `late`. The plan's `schemaVersion` is `2.0.0`, the schema `taskQualityFixture` already stores.
- `affectedCorrectionTasks` adds a task when that task `dependsOn` an affected task, and also when one of its slice predecessors is an affected task's slice. `side` has no predecessor and `bystander-task` depends on nobody, so `bystander-task` stays out. `late-task` enters AC-01.1 through that closure: it does not author `src/create.ts` or `src/update.ts`.
- `saveTaskRevision` then `selectTaskRevision` record execution revision 0 for each task the case includes, the same pair `workflow/preflight-quality-repair-basis.spec.mjs` uses, so `getCurrentTaskRevision` returns that revision. AC-01.10 leaves `early-task` unselected. The plan schema stays otherwise untouched.
- Owner matching for a usable `targetPaths` entry is exact equality with one `authoredPaths` string. `pathPrefixes` is not consulted. `src/`, `./src/create.ts`, `/src/create.ts`, `src/create.ts/`, and `src/create.tsx` do not equal `src/create.ts`.
- Usable `targetPaths` entries are the strings of length greater than 0 in an array, the same filter `packetFields` applies in `cli/status-integration-failure.ts`. A missing value, a non-array value, a non-string entry, and an empty string contribute nothing. `quality-interrupt.ts` does not import that function.
- For a slice checkpoint, `correctionOwners` builds one unique task-id list, then `affectedCorrectionTasks` adds the closure. A string `path`, or else a string `file`, is a slice path. `targetPaths` on that finding are ignored. A finding with neither string contributes `targetPaths` only when `classification` is the string `quality_failure`. The target set is the union of those usable entries. Slice paths select inside the checkpoint slice by the current `authoredPaths` and `pathPrefixes` rule, and no match there falls back to every task in that slice. When the slice-path set is empty and the target set matches at least one task, the owners are those tasks across the whole plan. When the slice-path set is empty and the target set is empty or matches nobody, the owners are the checkpoint slice. When the slice-path set is non-empty, exact target matches are added to it, and an empty target match adds no second fallback. The combined ids are unique, because `affectedCorrectionTasks` rejects a repeated owner.
- `affectedTaskIds` stays that closure after tasks with no current revision are dropped. `expectedRevisions` uses each included task's recorded revision. The interrupt does not call `saveTaskRevision` or `selectTaskRevision`.
- `blockQualityCheckpoint` is called with status `PREFLIGHT_FAILED`. The fixture transition drops effects, so the proof persists `effects.createInterrupt` with `store.createInterrupt` before the answer, the recording transition in `workflow/quality-answer-recovery.spec.mjs`. That pending interrupt has kind `quality_review`. The request artifact is the `quality-review-interrupt` JSON from the same call, and its `allowedActions` is `approve-correction` only.
- AC-02 calls `preflightQualityAnswer` with the blocked snapshot. The answer's `bindingHash` equals `snapshot.qualityCheckpointBindingHash`, its `findingIds` are the request's finding ids, its `rerunObligationIds` is empty, and its `expectedBudgetLedgerHash` is `quality.budgetHash(runId)`. `getTaskPlan` on that runtime returns the same four-task plan. The fixture has already selected its own plan, and `saveTaskPlan` under that `approvedPlanPolicyHash` does not replace the stored task rows, so the proof does not install the four tasks that way. `getAndValidateAuthorization` reads the fixture envelope. Its `allowedPathPrefixes` is `src`, and `src/create.ts` sits in that prefix as well as in `early-task`'s `authoredPaths`.
- `workflow/quality-answer-preflight.ts` stays unchanged. Path containment still requires each edit path to sit in that owner's `authoredPaths` and in the run's `allowedPathPrefixes`.
- `workflow/quality-interrupt.ts` is 5946 bytes on 2026-12-31 and stays at most 20480 bytes. The new spec file stays at most 20480 bytes.

## Public contract impact

The stored interrupt binding for this finding includes the earlier authoring tasks and their dependent closure. A pathless `quality_failure` whose usable `targetPaths` match nothing, or which has no usable `targetPaths`, still binds the checkpoint slice. The shell reply document is unchanged: `approve-correction` still carries `owners`, `editPaths`, and `expectedBudgetLedgerHash`. A directory in `targetPaths` adds no owner.

## Acceptance criteria

1. AC-01: A pathless slice preflight failure names the tasks that authored its files. Given a `late` slice checkpoint on the four-task plan. Then the binding's affected tasks are the unique author matches plus the existing dependent closure, a task with no selected revision is absent, and a directory entry adds no task. Cases: AC-01.1: `targetPaths` of `src/create.ts`, `src/update.ts`, and `src` includes `early-task`, `mid-task`, and `late-task`, omits `bystander-task`, and records revision 0 for each included task; AC-01.2: `targetPaths` of only `src` includes `late-task` and omits `early-task`, `mid-task`, and `bystander-task`; AC-01.3: a finding whose `path` is `src/summary.ts` includes `late-task` and omits `early-task` even when that finding's `targetPaths` also lists `src/create.ts`; AC-01.4: two pathless `quality_failure` findings, one with `targetPaths` `src/create.ts` and one with `targetPaths` `src/update.ts`, include `early-task`, `mid-task`, and `late-task` and omit `bystander-task`; AC-01.5: a finding with `path` `src/summary.ts` beside a pathless `quality_failure` whose `targetPaths` is `src/create.ts` includes `early-task`, `mid-task`, and `late-task` and omits `bystander-task`; AC-01.6: a pathless finding with classification `test_failure` and `targetPaths` `src/create.ts`, and the same finding with classification omitted, each include `late-task` and omit `early-task`; AC-01.7: a missing `targetPaths`, an empty `targetPaths`, a non-array `targetPaths`, and an array whose only entry is a non-string each include `late-task` and omit `early-task`; AC-01.8: `targetPaths` of `src/`, `./src/create.ts`, `/src/create.ts`, `src/create.ts/`, and `src/create.tsx` includes `late-task` and omits `early-task`, `mid-task`, and `bystander-task`; AC-01.9: `targetPaths` of an empty string, a non-string, and `src/create.ts` includes `early-task`, `mid-task`, and `late-task` and omits `bystander-task`; AC-01.10: `early-task` has no selected revision, `targetPaths` is `src/create.ts`, the binding omits `early-task` and `bystander-task`, includes `mid-task` and `late-task` at revision 0, and `getCurrentTaskRevision` for `early-task` stays null.
2. AC-02: The answer can edit the earlier authored file. Given the binding produced by AC-01.1, a pending `quality_review` interrupt, an approve-correction request artifact, the run's budget hash, and a run authorization whose `allowedPathPrefixes` includes `src`. Then `preflightQualityAnswer` accepts `approve-correction` for `early-task` at revision 0 with edit path `src/create.ts`, and rejects that owner when the edit path is `src/summary.ts`. Cases: AC-02.1: edit path `src/create.ts` is accepted; AC-02.2: edit path `src/summary.ts` is rejected with `PATH_CONTAINMENT_VIOLATION`.

## Failure defenses

- Guessing the rest of a truncated clone path, including a message that ends at `src/upd`, is not a success.
- Selecting `bystander-task` because its `pathPrefixes` entry equals the directory `src` is not a success.
- Treating `src/`, `./src/create.ts`, `/src/create.ts`, `src/create.ts/`, or `src/create.tsx` as `src/create.ts` is not a success.
- A finding with `path` or `file` still does not gain owners from its own `targetPaths`.
- A pathless finding whose classification is not `quality_failure` still does not gain owners from `targetPaths`.
- A usable `targetPaths` set that matches nobody, or a pathless `quality_failure` with no usable entry, still binds the checkpoint slice rather than the whole plan or an empty owner list.
- A partial match still does not fall back to the checkpoint slice.
- A task with no recorded current revision is left out of `affectedTaskIds`. The interrupt does not insert a revision for it.
- `allowedActions` for this preflight finding stays `approve-correction` only. The proof does not require refute or confirm.

## Verification plan

- `workflow/quality-preflight-owners.spec.mjs` proves every case through `blockQualityCheckpoint` and `preflightQualityAnswer`. Each test title contains `@ac AC-NN` and one `@case AC-NN.N`.
- The task command is `pnpm run test:unit`.
- This host declares no productEvidence, so this goal has no obligations file.

## Unresolved questions

_None_

## Assumptions

- The fitness-app changed-code line still slices the finding message at 120 characters. Both clone paths remain available as separate `targetPaths` entries.
- `workflow/quality-interrupt.ts` was 5946 bytes when this draft was written.

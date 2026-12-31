# Pinned host preflight

Reference for the optional `hostPreflight` object on one implementation route. No schema version changes. An absent key stays absent, so existing capability digests stay the same, and that route keeps the sandboxed preflight.

## Fields

`hostPreflight` is a closed object.

- `timeoutMs` is an integer from 1000 to 1800000. One `timeoutMs` covers the whole phase: worktree, hydration, preparation, and verify. The phase budget is the smaller of `timeoutMs` and the time left on the registered route deadline. After the base phase, dispatch is refused when less than `timeoutMs` remains, so a segment is not opened when its preflight could not finish. Host preflight time is not charged to the quality execution budget.
- `passEnv` is a sorted list of unique variable names, at most 32, and may be empty. An empty `passEnv` still provides `PATH` from the launcher, `CI=true`, `LANG=C.UTF-8`, a private empty `HOME`, and a private empty `TMPDIR`. Nothing else from the launcher environment is passed. Listing `HOME` replaces the private home. The profile rejects `PATH`, `CI`, `LANG`, `TMPDIR`, names that start with `CODEX_`, and names that end with `_API_KEY`. The launcher rejects the configured `codex.credentialEnv`. A listed name that is unset stops the phase and is named.

The object is part of the route capability and is copied onto the authorization card. A value changed after selection fails with `IMPLEMENTATION_ROUTE_SELECTION_CHANGED`.

## What runs

Host mode runs `verify.argv` in a hydrated and prepared disposable worktree: once on the base tree before the segment, and once on the accepted candidate before the final review. That pair replaces the two sandboxed preflight runs. `verify.argv` need not be a named check. The profile coverage mode must still equal the authorized mode.

The base worktree is `worktree` and the candidate worktree is `worktrees/integration`, both under the live run directory. Both are detached at the authorized base commit. The candidate tree is applied as uncommitted changes. Neither path is written onto the run snapshot. Each worktree is removed when its phase settles.

`verify`, the hydration plan, and `hostPreflight` are read from the profile at the run root and hashed on the base event. The candidate phase requires the same hashes. Frozen commands still execute candidate scripts: package scripts, install lifecycle scripts, build scripts, and tests. A candidate edit to the host profile cannot select another verify command, install command, hydration step, or copy rule.

A preflight that selects affected packages by diff against the base may do almost nothing on the base tree. The base pass then proves little beyond a working command, environment, and receipt.

The preflight is not sandboxed. It does not change the sandboxed checks, their isolation, or their 30 second cap. Those still apply to a route without this key.

## Scrub

The scrub prevents accidental inheritance only. The scrub is not containment. The preflight runs candidate code as the operator's user, with network access, so that code can read files the user can read. `/proc` can see the launcher environment. The same exposure already exists on the API route.

Stored output still passes the existing sanitizer. The exact value of each `passEnv` variable of 8 or more characters is replaced with `[redacted]` before anything is stored. Do not pass a secret shorter than 8 characters. Shorter values are stored unchanged, because replacing a value such as `1` or `5432` would corrupt the report.

## Stored results

A pass on the candidate stores one `VERIFICATION_PASSED` event of kind `pinned-canonical-preflight` with `mode: "host"` and sets `preflightBindingArtifact`. Reopening confirms that record and starts no command. Confirmation does not look for sandbox qualification fields.

A failed or interrupted host preflight is not rerun. The run is `FAILED` with `lastError.code` `TASK_EXECUTION_FAILED` and one of these `lastError.metadata.reason` values:

- `PINNED_HOST_PREFLIGHT_BASELINE_FAILED`: the base verify command, its receipt, or its coverage check failed. No segment opens.
- `PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED`: the same check failed on the candidate.
- `PINNED_HOST_PREFLIGHT_UNUSABLE`: the worktree, hydration, preparation, environment, timeout, or deadline failed. `metadata.phase` is `base` or `candidate`, and `metadata.stage` names the step.

There is no repair segment and no fallback between host mode and the sandboxed preflight.

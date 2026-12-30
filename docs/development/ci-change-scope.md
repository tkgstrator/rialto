# CI change scope classifier

A documentation-only change skips the heavy jobs. The classifier is an inline shell step, the
`change-scope` job, in two workflows:

| Workflow | Runs on | What a documentation-only result skips |
| --- | --- | --- |
| `.github/workflows/integration.yaml` | pull requests, pushes to `develop` and `master`, manual runs | Biome Check, Type Check, Test, DB Integration, E2E |
| `.github/workflows/deployment.yaml` | pushes to `develop` (the job does not run on `master`) | Verify, Verify DB Integration, Verify E2E, Smoke Test Image, Build and Push |

It reports one output, `code_changed`, and writes the reason to the job summary.

## Decision rules

`code_changed=false` requires every changed file to have been added or modified and to appear,
by its exact path, in `DOC_PATHS`. Everything else is `true`:

- Any event other than `pull_request` (`integration.yaml` only) or `push`.
- A forced push.
- A push for which the last successful run of the same workflow on the branch cannot be found,
  or is not an ancestor of the pushed commit.
- A failed or empty diff.
- A deleted file, a type change, or any other status. Renames are compared as a delete and an add.
- A path that is not listed. There are no globs or directory prefixes.

A pull request is compared as `base...head`. A push is compared from the last **successful** run,
not from `github.event.before`: a newer push replaces a run that has not finished, so a
documentation push would otherwise hide the code push before it.

A job that depends on `change-scope` also runs when that job fails.

## The allowlist

`DOC_PATHS` lists documentation that neither the product nor a test reads. Each workflow holds its
own copy, so change both together. A new document runs the heavy jobs until it is added.

## Required checks

Branch protection of `develop` requires `Biome Check`, `Build`, `Commit Lint`, `Test` and
`Type Check` by name. A job skipped by its `if` satisfies it. `Build` runs always and fails unless
each job it needs passed, or was skipped for a legitimate reason.

A skip means the checks were **not executed**, not that they passed. Commit Lint and, for pull
requests into `master`, PR Base Guard run either way.

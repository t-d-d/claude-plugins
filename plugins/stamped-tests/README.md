# stamped-tests

Some checks are too slow to run on every commit: LLM evals, large
property-based tests, page-level browser tests, model checking. stamped-tests
records such a check's passing result in git as a stamp, and reruns the check
only when its input files change.

- The stamp is a file in the repo, so it is valid on a laptop, on a pull
  request and on main. There is no cache server.
- A task declares its inputs as globs. Each full run is traced, and a task
  that read a file its globs do not cover gets no stamp.
- A session and a workflow run the same script at the same release tag.
  Nothing is copied into your repo.

The plugin holds three things:

- the skill `stamped-tests:stamped-tests`, which tells a session how to set
  the tier up, add a task and keep it honest;
- [`action/stamp.mjs`](action/stamp.mjs), the script, with no dependency
  beyond Node and git;
- [`action/`](action/action.yml), a composite action that runs the script in
  a workflow.

## Declare a task

`stamp.config.json` at the repo root:

```json
{
  "tasks": {
    "eval-summaries": {
      "run": "npm run eval:summaries",
      "inputs": ["evals/summaries/**", "src/prompts/**", "package-lock.json", "!evals/summaries/result.json"],
      "covered": ["node_modules/**"],
      "env": ["EVAL_MODEL"],
      "tools": ["node --version"],
      "result": "evals/summaries/result.json"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `run` | The command. Exit 0 is a pass. |
| `inputs` | Globs of repo files to hash. `!` excludes. A file git ignores cannot be an input. |
| `covered` | Files the task may read unhashed, because a hashed input pins them, as a lockfile pins `node_modules`. |
| `env` | Names of variables whose values change the result. The values are hashed and never stored. |
| `tools` | Commands whose output pins a version. |
| `result` | A file the task writes. Its contents go into the stamp, so a score shows in the diff. |

A task's own entry is part of its hash, so editing one task leaves the
others fresh.

## Run it

| Command | What it does |
|---|---|
| `check` | Compares each task's inputs with its stamp in `.stamps/`, and names the files that drifted. Exits 1 if any task is stale or missing. |
| `run` | Runs each stale task under `strace`, and writes a stamp if it passed and its globs cover what it read. |
| `audit` | Reruns fresh tasks and writes nothing. Exits 1 if a stamp says pass and the rerun fails. |
| `list` | Shows each task's state. |

Flags:

- `check --require-traced` rejects a stamp from an untraced run.
- `check --require-author=stamp-bot` rejects a stamp whose last commit has
  another author. It needs full history.
- `run --strict` also fails on a path the task looked for that does not
  exist and that no glob would match, and refuses to stamp untraced.
- `run --no-trace` skips the trace. `run --force` reruns fresh tasks.

Commit `.stamps/` with the change that made a stamp stale.

## Run it in CI

```yaml
- uses: actions/checkout@v4
  with:
    ref: ${{ github.head_ref || github.ref_name }}
- uses: t-d-d/claude-plugins/plugins/stamped-tests/action@stamped-tests--v0.1.0
  with:
    command: run
    args: --strict
    commit: true
```

| Input | Meaning |
|---|---|
| `command` | `check`, `run` or `audit`. |
| `args` | Extra flags for the script. Empty by default. |
| `commit` | `false` by default. When `true`, the action commits `.stamps/` as `stamp-bot` and pushes to the checked-out branch, whether or not the script passed, so the tasks that did pass keep their stamps. |

The action sets `STAMP_RUNNER=ci`. A named runner reruns a stamp that
another runner wrote, so a stamp written on a laptop is replaced by a traced
one the first time its branch reaches CI. Leave `commit` off to keep the
commit step in your own workflow.

[The example workflow](skills/stamped-tests/assets/github-workflow.yml) has
three jobs: one stamps pull requests, one gates main, one audits nightly.

## What it cannot see

- **Tracing needs Linux.** On macOS, and where ptrace is not allowed, `run`
  writes a stamp marked untraced. `check --require-traced` rejects it, and
  the next `run` that can trace replaces it.
- **Inputs that are not files.** A model behind an alias, a remote API, the
  clock. Pin them through `env` or `tools`.
- **Flaky tasks.** One pass is recorded as a pass. Only `audit` finds this,
  so schedule it.
- **Forgery.** The author check stops a stamp committed outside CI by
  accident. A git author name can be set to anything.
- **Two pull requests that change one task's inputs.** Both rewrite the same
  stamp file, so the second to merge has a conflict and reruns the task.

## Use it in one repo

List the plugin in the repo's `.claude/plugin-sources.json` and load
[plugin-sources](../plugin-sources/README.md) as its README describes:

```json
{
  "plugins": [
    { "repo": "t-d-d/claude-plugins", "ref": "stamped-tests--v0.1.0", "path": "plugins/stamped-tests" }
  ]
}
```

Call the action at that same tag. A new version reaches the repo when both
name the new tag.

## Use it in every repo

Install it on your claude.ai account, under Customize, then Plugins, from
this marketplace. Every cloud session you start then has the skill, whatever
repo it works on: see [the account, or a list](../plugin-sources/README.md#the-account-or-a-list).
A repo's workflow still names the action's tag itself.

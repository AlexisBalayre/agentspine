# 0001 — Architecture decisions

Status: accepted · Date: 2026-09-14

The decisions that define `agentspine`, in the order they were taken. Each records the option
taken, the rejected alternatives, and the cost accepted. A later one may reverse an earlier one;
where it does, both say so.

## 1. Scaffolder, not sync engine

`agentspine` writes files once. It is not a compiler that keeps a canonical source and rendered
per-tool outputs in sync.

- **Rejected:** a compiler with `--check` drift detection in CI; a package manager with a registry.
- **Cost accepted:** a user's setup fossilises at the version they scaffolded.
- **Mitigation:** a version stamp (tool version, selected options, per-file hash) is written at
  scaffold time, so a future `agentspine diff` remains possible without committing to one now.

Delivery is `npx agentspine`. Templates ship **inside** the published package — never fetched at
runtime — so the tool and its content version together and the CLI works offline.

Constraints that follow: Node >= 20, ESM, near-zero runtime dependencies (npx cold start is the
budget), and **the emitted output is Node-free**. A Python or Go repo gets markdown and POSIX
shell, no `package.json`, no `node_modules`.

## 2. Scope: conventions + hooks + skills + workflow scripts

- **Rejected:** memory-only (`AGENTS.md` and little else — the `AGENTS.md` convention already
  gives that away for free); memory + hooks without a skill library.

## 3. `.agents/` is canonical; symlinks reconcile

One real directory of content. Per-tool directories hold pointers and wiring only.

Cheapest mechanism first:

1. **Native** — the tool already reads `.agents/skills/`: do nothing (opencode, Mistral Vibe).
2. **Config-declared** — point the tool at the path (Vibe `skill_paths`).
3. **Symlink** — `.claude/skills -> ../.agents/skills`, same for Cursor and Codex.
4. **Copy** — `--no-symlink` fallback.

- **Rejected:** copying everywhere, which recreates the N-copies drift the tool exists to prevent.
- **Cost accepted:** Windows. Symlinks in git need `core.symlinks=true` plus Developer Mode or
  admin; a bad setup materialises the link as a text file and skills silently fail to load.
  Detection and fallback are required, and `doctor` must catch it.

## 4. Hook adapters: three normalised events

Policy scripts are tool-agnostic and written once. A per-tool adapter parses that tool's native
input, exports a common contract (`AGENT_EVENT`, `AGENT_TOOL`, `AGENT_COMMAND`, `AGENT_FILES`,
`AGENT_PROJECT_DIR`), calls the policy, and maps the exit code back to the tool's convention.

Normalised events, capped at three: `pre-tool:bash`, `post-edit`, `turn-end`.

- **Rejected:** lowest-common-denominator hooks; per-tool bespoke hook sets.
- **Cost accepted:** blocking semantics are the least portable part and blocking is the whole
  point of the git-safety policy. Claude Code blocks on exit 2; Cursor expects a JSON verdict;
  Vibe and Codex differ again; opencode has no shell hooks at all and needs a JS plugin shim that
  shells out. A hook that silently fails to block is worse than no hook.
- **Not ported:** anything without a counterpart (Claude's `PreCompact`, the comment-pruner
  dispatch) stays Claude-only and is documented as such.
- **False positives are preferred to bypasses.** `git-safety` matched the raw command text, so a
  command merely *containing* a dangerous pattern as data — a heredoc documenting one, a `grep`
  for it — was blocked. Parsing shell instead would mean a parser that can disagree with the
  user's actual shell, and a disagreement there is a bypass rather than an inconvenience.
  Confirmed the hard way while building this: writing these very policies through a shell heredoc
  tripped them. **Reversed by decision 27**, which reads the commands the line would run instead —
  keeping this preference as the constraint on the parser rather than as an argument against
  having one.

## 5. Stack-agnostic quality gate

One gate runner, no language knowledge in the script. Commands come from `.agents/quality.toml`,
seeded by repo detection (`pnpm-lock.yaml`, `pyproject.toml`, `go.mod`, `Cargo.toml`) and
confirmed in the wizard. An empty value skips the step; an unknown stack is a silent no-op.

The config holds an **array** of per-path entries, so a repo with a TypeScript frontend and a
Python API is expressible without hand-editing shell.

- **Rejected:** emitting a per-stack gate script; wizard presets copied in verbatim.

## 6. Verification: fixtures over live runs

- Golden-file tests: inputs to exact emitted tree.
- Schema validation of emitted JSON/TOML against each tool's published schema. **Not built.** What
  exists instead is narrower and stronger where it applies: the emitted Vibe `hooks.toml` is parsed
  by Vibe's own strict loader (decision 17).
- **Contract fixtures**: the real stdin payload each tool sends for each normalised event,
  captured by hand once, committed under `test/fixtures/<tool>/<event>.json`, and asserted
  against every adapter — including that the blocking path returns that tool's refusal shape.
- `agentspine doctor`: runs where the tools are actually installed and authenticated, fires a
  probe hook on a sentinel command, and reports per tool. It is also the bug-report format.
- **Explicit non-goal:** live agent runs in CI (five auth'd CLIs, cost, flake, no headless Cursor).
- **Cost accepted:** fixtures go stale silently when a tool changes its payload. Mitigated by a
  dated "verified against" table, not by a docs-diff job.

## 7. Core plus opt-in packs

`core` always: `AGENTS.md` skeleton, conventions skeleton, hooks and adapters, quality gate,
worktree scripts. Then `--packs thinking,engineering,review`.

- **Never shipped:** skills encoding a specific employer's security stack or issue tracker.
- **Cut:** scaffolding skills written against a fictional demo product. One is reproduced in
  `docs/examples/` as a worked example of how to write a scaffolding skill.
- **Cost accepted:** de-coupling is the bulk of v1. Ported skills must not reference repo-specific
  convention paths; they ask for the project's conventions if any are defined.

## 8. Agents: intersection-only, three tools

Amended by decision 28: Claude Code's copy is rendered, not symlinked.

Skills are portable because all five tools converged on `SKILL.md`. Agents did not.

Canonical `.agents/agents/*.md` carries only the intersection of frontmatter (`name`,
`description`, body) and is symlinked to Claude Code, opencode, and Cursor. Nothing is emitted for
Mistral Vibe (user-global TOML launch profiles) or Codex (config-embedded) in v1.

The review pack degrades: with no named agents present, `pr-ci-review` carries its reviewer
prompts inline and dispatches them through whatever delegate primitive the host tool has.

- **Cost accepted:** shipped agents cannot restrict their own tool access on any tool, because
  Claude's `tools:` list and opencode's `tools:` map are incompatible and there is no evidence
  agents tolerate unknown frontmatter keys the way skills do. Claude's `Use PROACTIVELY`
  auto-dispatch has no portable equivalent and is documented as Claude-only.

## 9. Install safety

The common case is a repo that already has a `CLAUDE.md` and a `.cursor/`.

- Refuse to run on a dirty git tree without `--force`. Git is the backup.
- Markdown: write if absent; otherwise insert or replace only between
  `<!-- agentspine:start -->` and `<!-- agentspine:end -->`. This is also the re-run path.
- JSON (`settings.json`, `hooks.json`): parse and deep-merge. Add the hooks block; leave
  permissions, MCP servers, and model settings alone. Warn and refuse on a genuine conflict rather
  than silently winning.
- TOML (`.codex/config.toml`, `.vibe/config.toml`): text-splice a managed block. No parse, no
  round-trip, so comments and key ordering survive.
- **Cost accepted:** TOML conflict detection degrades to "the managed block exists and differs".

## 10. Dual-mode CLI, flag-complete

A large share of installs will be an agent running the command, not a human. Interactive prompts
render ANSI, block on a TTY, and hang in a subprocess.

Interactive only when stdin is a TTY **and** no flags were passed. Otherwise fully
non-interactive, on detection-based defaults. Three rules:

- **Flag-complete.** Every prompt has an equivalent flag, so any interactive run is reproducible as
  a single command.
- **Plan, then apply.** `init` prints the exact file list — created, merged, symlinked, skipped —
  and applies on confirm. `--yes` skips the confirm, `--dry-run` never writes. Non-TTY without
  `--yes` prints the plan and exits non-zero rather than guessing.
- **`--json`** on `doctor` and on the plan. `doctor` output is the bug-report format; nobody should
  parse box-drawing characters.

- **Cost accepted:** the flag set is a public API from v0.1.
- **Inferred configuration is never silently active.** A `quality.toml` command that detection
  guessed, with nobody confirming it, is written commented-out with a `TODO`. Active only after an
  interactive confirm or an explicit flag. A gate the user believes is running but is not belongs
  to the same failure class as a hook that fails to block.

## 11. The repository dogfoods its own output

`.agents/skills` in this repo symlinks into `templates/agents/skills/`, so editing a skill while
working here edits the shipped skill. The committed per-tool wiring is the worked example.

CI runs four jobs:

1. `typecheck` and `build`
2. `vitest` — golden files, schema validation, adapter contract fixtures
3. `agentspine --check` — fails when the committed tree differs from what the current generator
   would emit. This is the integration test: free, no API keys, and it catches a generator change
   the committed tree did not follow. It compares *content*, not inodes, so the shared trees this
   repo symlinks into `templates/` resolve to the same bytes a copy would and do not read as drift.
4. `shellcheck -s bash` over `templates/agents/hooks/**/*.sh`

- **Cost accepted:** dogfooding exercises one stack only. Detection for Python, Go, and Rust needs
  small fixture repos under `test/`, asserted against the detector.
- **Cost accepted:** editing `.agents/` edits shipped content through a symlink. `CONTRIBUTING.md`
  must say which path is canonical.

## 12. bash 3.2, and `jq` is a prerequisite

Emitted shell targets **bash 3.2** — the version macOS ships, and what Git Bash provides.
`shellcheck -s bash` enforces it; bash-4-only features (associative arrays, `${var,,}`) are banned.
POSIX `sh` was rejected: it costs `pipefail` and buys no real reach.

Adapters must read JSON from stdin, and **macOS ships no `jq`**. Hand-rolled shell JSON extraction
is rejected outright: the field being parsed is the command under guard, so a parse bug defeated by
an embedded quote is a bypass in the hook whose only job is blocking. Where a tool exposes the same
data as environment variables, those are preferred and `jq` is not invoked.

Missing-`jq` behaviour, chosen so it can never be quiet:

- `init` refuses to wire hooks, suggests the install command, and offers `--skip-hooks`.
- `doctor` reports a hard failure.
- If `jq` disappears later, the adapter **fails open** and writes a loud warning to stderr on every
  invocation. Failing closed would block every Bash call in every session and read as a broken tool.

## 13. v0.1 is a vertical slice: Claude Code and opencode

Those two bracket the difficulty. Claude Code has rich shell hooks with matchers; opencode has no
shell hooks at all and needs a JS plugin shim. A contract satisfying both ends generalises; one
proven on Claude Code alone proves nothing about portability, which is the thesis.

**Verified before committing to the design (2026-09-14):** opencode plugins *can* block. The
`tool.execute.before` hook aborts a tool call by throwing, so the shim can spawn the shared adapter
and throw on exit 2. Had it been unable to block, `git-safety` would have been Claude-only and the
product's framing would have had to change.

Sequence: **v0.1** two tools, complete stack, published early with the support matrix leading the
README. **v0.2** Codex, Mistral Vibe, Cursor. **v0.3** the skill packs — content de-coupling should
not block the mechanism.

- **Rejected:** breadth-first across five tools with skills only (barely more than what the
  `AGENTS.md` convention already gives away); depth-first on Claude Code; all five at once.

## 14. v0.2 addendum: what the remaining three tools did to the contract

Verified 2026-09-14 while wiring Codex, Mistral Vibe and Cursor. The three-event contract survived
all five hosts unchanged, but two findings are worth recording because they justify the adapter
layer more sharply than the original argument did.

**Codex is Claude-shaped.** Same event names (`PreToolUse`, `Stop`), same stdin fields, same
"exit 2 blocks with the reason on stderr" convention. One `claude-shaped.sh` implementation now
serves both, with three-line wrappers naming the tool. The wrappers are kept rather than collapsed:
wiring and `doctor` output name a tool, not a shape, and the shapes can diverge at any release.

**Mistral Vibe inverts the blocking convention.** It does not honour exit 2. A hook denies by
exiting **0** and printing `{"decision": "deny", "reason": …}` on **stdout**, with stdout reserved
for that JSON. Its adapter therefore translates: it captures the policy's stderr, and on exit 2
emits the JSON denial and exits 0. Vibe's own model does carry a `CLAUDE_CODE` protocol option, but
it is not settable from a TOML-declared project hook, so translation is the only route.

This is the case the design was built for. A policy that spoke a host protocol directly would have
been silently unenforced on Vibe — exit 2 would have been read as a hook error, not a denial, and
`git-safety` would have allowed everything while appearing wired.

`doctor` now probes four of the five with a real payload and asserts the block landed, each against
its own convention. opencode remains unprobeable without a live session.

## 15. v0.3: packs, and a CI guard instead of a promise

The first two packs ship: `thinking` (7 skills) and `engineering` (3). Both are opt-in and off by
default.

De-coupling turned out far cheaper than budgeted. The measured coupling — 20 files touching
`docs/conventions/`, 17 touching a fictional product — concentrated in a handful of *lines*, not a
rewrite of every skill: a doc-location table, a set of domain-specific vocabulary examples, a
generated-artifact list naming one stack's tools, and two lines of guidance in `write-a-skill`.
Each became a question the skill asks the project instead of an answer it assumes.

**The leak audit is now a script, not a promise.** `scripts/audit-templates.sh` fails CI when
shipped content carries employer or personal fingerprints (vendor names, tracker keys, internal
hosts) or references to the repository this content came from. Auditing by intention does not
survive the fifth port at midnight; auditing in CI does. It was verified by planting a leak and
watching it fail, on the same principle as every other check here: a guard nobody has seen fail is
not yet a guard.

The audit that motivated it found no employer secrets in the ported set — the three hits were a
generic mention of a well-known CI tool, a fictional org in an example URL, and two config *key*
names. The genuinely sensitive skills were excluded from the port at decision 7 and remain excluded.

## 16. The review pack, and two skills that could not travel

The `review` pack ships seven reviewer subagents, a `review-changes` orchestrator and
`address-review-comments`. Agents install to `.agents/agents/` and are symlinked into Claude Code,
opencode and Cursor; Codex and Mistral Vibe get nothing, and the orchestrator carries a documented
degradation path so the review loses its mechanism rather than its existence.

Frontmatter is stripped to `name` and `description` on the way in, per decision 8. `tools` and
`model` are dropped: Claude's list and opencode's map are incompatible, and unlike skills, agents
are not documented to ignore unknown keys.

**Two skills were dropped rather than ported, and the reason is the same for both: their data
source does not exist outside the originating repository.**

- `pr-ci-review` presumes a private GitHub action — a preflight that supplies the review mode, a
  config-restore step, records committed to a metrics branch, and a poster that renders a JSON
  record onto the PR. Roughly a third of the skill addresses that harness. What shipped instead is
  `review-changes`: the same roster, gating, briefing and consolidation discipline, with the CI
  machinery removed and a name that does not promise a pipeline.
- `review-retro` mines the records that pipeline produces. With no records, it has nothing to read.

Shipping either as-is would have produced a skill that reads plausibly and cannot work — the
failure mode this project has rejected at every other decision.

**The leak audit caught something the manual pass missed.** A reviewer manifest carried an
`(ACME-XXXX)` example token and a `core.md` reference on a line my case-sensitive grep skipped. The
script is case-insensitive and ran on every file, which is the entire argument for decision 15: a
check that runs is worth more than an intention that is careful.

## 17. Correcting the record, and the gate that was only written down

An audit of these decisions against the code found five agreed items unbuilt, two of which this
document described in the present tense as though they were running: the `--check` drift gate and
schema validation of emitted config. A design record that overstates what exists is worse than a gap,
because it stops anyone from noticing the gap.

- **`--check` is now built and wired into CI**, and the repository is genuinely scaffolded by its own
  tool rather than partially by hand. Turning the gate on immediately found 18 paths the tool would
  emit that had never been emitted — the dogfooding in decision 11 was real for hooks and settings
  and aspirational for everything else. It was then verified the only way a guard can be: by
  breaking `CLAUDE.md` and watching the gate fail.
- **Schema validation is marked unbuilt** rather than described as a job that runs.

Still unbuilt and now recorded honestly: the version stamp (decisions 1 and 9), a symlink-failure
fallback for Windows (decision 3), and interactive tool/pack selection (decision 10 — today the
interactive path is a single confirm, and every option is reachable by flag).

## 18. Tracking the September 2026 template, and a project map instead of a layout

Amended by decision 29: `planning` also requires `review`, and `resolving-merge-conflicts` is
retired.
Amended by decision 36: `resolving-merge-conflicts` is back in `engineering`.

Date: 2026-09-17

The skills and reviewers were ported from a Claude Code configuration template that has since
refreshed its skills from upstream (mattpocock/skills), adopted upstream's names and added nine
skills. This decision records how that version was taken in, and what had to change for the port
to stay portable.

**Upstream names are adopted.** `diagnose`, `resolve-merge-conflicts` and `write-a-skill` become
`diagnosing-bugs`, `resolving-merge-conflicts` and `writing-for-agents`. A one-to-one name mapping
makes the next sync a diff rather than a translation. Nothing is published yet, so no installed
base carries the old names.

**The upstream template assumes a layout; agentspine cannot.** Its skills now read commands from
`.claude/project.env`, docs from a fixed `docs/` tree, the trunk from config, and a tracker through
`.env` identifiers. A repository scaffolded by agentspine has none of these. The first port
answered the same problem with "ask the project" in each skill, which made every skill ask. This
one gives them a single place to look: a **project map**, a table in `AGENTS.md` outside the managed
markers, naming the commands, the trunk, the tracker and where each kind of doc lives. Every host
reads `AGENTS.md`, so the map costs no wiring.

**`adapt-to-project` ships in core, not in a pack.** The map needs a writer, and decision 10 left a
gap: an agent running `init` without a TTY gets inferred gate commands written commented out, with
nothing that ever finishes the job. The skill closes both: it runs each inferred command, activates
only what passes once the user confirms, and writes the map. It also sets `GIT_TRUNK` when the trunk
is not `main`, since git-safety otherwise guards a branch the project does not use. Skills stay
opt-in; this is the one that makes the rest work.

- **Rejected:** a `test` key in `quality.toml`. The gate runs at every turn end; tests do not
  belong there, and a key the gate ignores is a trap.
- **Rejected:** shipping `.claude/project.env`. It is one tool's directory and would be a second
  config beside `quality.toml`.

**`planning` requires `thinking` and `engineering`.** `wayfinder` invokes `grilling`,
`domain-modeling`, `prototype` and `research`; `implement` invokes `tdd`. Installing `planning`
alone would ship skills that name skills that are not there, so the plan pulls the required packs
in and lists them. `tdd`'s pointer to `codebase-design` is an optional aside and already shipped
that way, so `engineering` stays standalone.

**Tracker wiring is host-neutral.** Upstream names one vendor's MCP tools and `TRACKER_*` variables,
which the leak audit rejects by design. The planning skills instead use whatever tracker the session
can reach, take identifiers from the map or ask once, and fall back to local markdown under
`docs/plans/`. Upstream keeps that directory out of git with a pre-commit hook agentspine does not
emit, so the skills ask whether to commit or ignore it rather than claiming a guard that is absent.

**Cost accepted: user-only skills are not user-only everywhere.** Nine skills at this point are
meant to fire only when a human names them, marked with `disable-model-invocation: true` (fifteen once
decision 19 added four more and decision 21 restored `pr-ci-review` and `review-retro`; the
frontmatter is the authoritative list). Verified 2026-09-17, only
Claude Code and Cursor honour it. Codex and opencode each have a different native switch, unbuilt;
Mistral Vibe has none. On those three the skills are model-invocable and their descriptions load
into context. The gap is recorded in the capability matrix rather than emulated.

**Not taken in:** upstream's convention spot-check, file-naming, generated-path and comment-pruner
hooks. They would fit the three normalised events, but each is a new policy with its own blocking
and false-positive trade-offs, not a refresh of one already shipped, so each is its own port. Its
personal-integration skills stay out under decision 7.

## 19. The rest of the template's portable skills

Date: 2026-09-17

Six more skills come across from the template: `grill-me`, `grill-with-docs`,
`improve-codebase-architecture` and `caveman` into `thinking`, `find-dead-code` into `engineering`,
and `pr-description` into `review`. The same substitutions as decision 18 apply: the project map
instead of `.claude/project.env` and a fixed `docs/` tree, the host's tracker instead of one
vendor's tools, and a fallback wherever a step assumes sub-agents.

- **`improve-codebase-architecture` sits in `thinking`, not `engineering`** where the template files
  it. It cannot run without `grilling`, `codebase-design` and `domain-modeling`, and placing it
  beside them avoids making `engineering` depend on another pack for one skill.
- **`pr-description` defers to the repository.** A PR template under `.github/` or a documented
  title convention wins over the skill's own house style, and it adds an attribution footer only
  when the project or host requires one. The template's rule forbidding attribution is a personal
  preference, and a shipped skill must not override a host's attribution policy.

**Still excluded, each under an existing decision:** `fix-sonar`, `fix-wiz` and `wiz` encode one
security stack, and `obsidian-vault` and `daily-note` one person's notes (decision 7).
`backfill-issues` is built on one tracker's model of cycles, estimates and labels, which a
host-neutral rewrite would have to invent (decision 7).

## 20. Worktree scripts, finally in core

Amended by decision 33: `worktree-clean.sh` is gone; `worktree-remove.sh --merged` does its job.
Amended by decision 35: `worktree-create.sh` branches from origin's default branch.

Date: 2026-09-17

Decision 7 listed worktree scripts in `core`; they were never built. They now ship as
`.agents/scripts/worktree-create.sh` and `worktree-clean.sh`, ported from the template: create puts
each change in `.worktrees/<name>` on a `<prefix>/<name>` branch and installs dependencies inside
it; clean removes prefixed worktrees whose remote branch is gone.

- **Config lives in a committed `.agents/worktree.env`**, created once and never overwritten, like
  `quality.toml`. The install command is project knowledge every clone needs, so it cannot live in
  `.env`, which is per-machine and usually ignored. It is sourced as shell, which is the same trust
  as running the script itself.
- **A failed install fails the create.** The template's script let the install error abort under
  `set -e` with no message saying which step failed; an agent reading only the exit code could
  still start work in a worktree with no dependencies. The script now names the failed command.
- **`.gitignore` gets a managed block** for `.worktrees/`, spliced with `#` markers, the same
  mechanism as the TOML blocks. The splice flag is renamed from `toml` to `hashComments` to say so.
- **Dropped from the template's script:** the CodeGraph index step, since agentspine does not ship
  CodeGraph.
- **Not added:** a git-safety rule blocking `git checkout -b` on the trunk in favour of worktrees.
  It would force one branching style on every project the hook lands in.

## 21. The CI review pipeline, and where its Node lives

Date: 2026-09-17

Decision 16 dropped `pr-ci-review` and `review-retro` because they presume a GitHub Actions
pipeline, and shipping a skill that reads plausibly and cannot work is the failure this project
rejects. That reasoning holds only while the pipeline is absent, so the pipeline ships too, as the
opt-in `ci-review` pack: the two skills plus `.github/workflows/claude-code-review.yml`. The pack
requires `review`, whose reviewer agents it dispatches.

**The deterministic half lives in agentspine, not in the user's repository.** The template carries
~1,000 lines of TypeScript, a `zod` dependency and a pnpm lockfile under `tools/review/`. Copying
that would break the Node-free rule for every repo that enables the pack, including Python and Go
ones. Instead the tooling is `agentspine review preflight|schema|post|metrics`, and the emitted
workflow installs `agentspine` pinned to the version that scaffolded it. What lands in the
repository is one YAML file. Node exists only on the CI runner, which already had to install it.

- **Resolved in decision 23:** until agentspine was published, `npm install --global
  agentspine@0.0.0` could not resolve and the install step failed red. v0.1.0 is on npm, so an
  emitted workflow installs the version that scaffolded it.
- **Cost accepted: the CI contract is now agentspine's public API**, pinned per scaffold. A record
  written by one version is read by the retro under another, which is what `schema_version` is for.
- **`zod` was not taken as a runtime dependency.** It did two jobs: emitting the contract as JSON
  Schema, and validating the model's output. The schema is now a frozen literal, generated once
  with zod from the template's source, and a ~40-line walker validates against that same literal.
  One source of truth, no npx cold-start cost, and the walker implements only the seven keywords
  the schema uses.

**A restore gap the layout creates, and closes.** claude-code-action restores the config it executes
at startup (`CLAUDE.md`, `.claude/`, `.mcp.json`) from the base branch, so a PR cannot rewrite the
reviewer that reviews it. In an agentspine repository `.claude/skills` and `.claude/agents` are
symlinks into `.agents/`, and `.claude/settings.json` runs hook adapters from `.agents/hooks/`:
none of that is covered by the action's list, so a PR could have supplied its own orchestrator,
reviewer manifests or hook scripts to a job holding the review token. The emitted workflow extends
the action's own treatment to `AGENTS.md` and `.agents/`, snapshotting the PR's copy under
`.claude-pr-agents/` for reviewers to read unexecuted. The first version used `.claude-pr/`, which
the action empties before taking its own snapshot (`src/github/operations/restore-config.ts:280`
at v1.0.237), so no reviewer ever saw those copies; it also copied them through the checkout,
where the PR can commit the destination as a symlink into the action's own code. The snapshot is
now written blob by blob from the head commit into a directory the step creates. The list is the
workflow's `RESTORE_PATHS`, because restoring a symlink does not restore what it points at: a
repository whose `.agents/skills` links into another directory (this one links into `templates/`)
must add that directory, or the PR's copy of a skill is still what runs. The test drives the
workflow's own `run:` block, so the shell that ships is the shell asserted.

**The action gets the workflow token, not an app token.** `claude-code-action` exchanges its
OAuth token for a GitHub App token, and that exchange 401s unless the workflow file on the PR is
byte-identical to the copy on the default branch. Found by running it: the first live run was a PR
that edited the workflow, and it failed there rather than in review. Passing `github_token` skips
the exchange, and the review only ever reads through that token, since the poster is what writes.

**The poster runs in its own job, so the containment is the token.** The pipeline's own first
review pointed out that the tool allowlist only narrows: `Bash(gh api repos/*)` matches on prefix,
so a call appending `-X POST` is not excluded, and the entry cannot simply go (the orchestrator
reads the PR's comment threads through it, and an unlisted verb halts the run at a permission
prompt nobody can answer). The model's job therefore holds `contents: read`, `pull-requests: read`,
`issues: read` and nothing else, while `post-review` holds the write scopes, runs on `always()`,
and builds its verdict from an artifact: a review talked into writing to the PR has no token that
could. The cost is a second checkout and tooling install per run, and a hand-off contract, since
the structured output crosses as a file once a findings record outgrows a job output.

- **Amended in decision 31:** the token contains what reaches GitHub, not what the model can run
  on the runner. Managed settings, a Bash sandbox and a credential scrub now hold that, and
  `Bash(gh api repos/*)` is gone from the review.

**Reviewer model tiers are set at spawn time, not in frontmatter** (effort cannot be, see decision
28)**.** Decision 8 strips `model:` from
shipped agents because the key is not portable. Left there, `correctness` and `security` would
inherit the orchestrator's sonnet and the "never downgraded" promise would be quietly false, so
`pr-ci-review` now sets each reviewer's and validator's model explicitly when it spawns them.

## 22. User-invoked skills on a host that does not read the key

Date: 2026-09-17

Fifteen shipped skills are meant to fire only when a human names them, and they say so with
`disable-model-invocation: true`. Decision 18 recorded the gap: only Claude Code and Cursor honour
that key. Codex's own mechanism now ships, opencode's does not, and the reason for the asymmetry is
what this decision records.

**Codex: emitted.** Each user-invoked skill carries `agents/openai.yaml` beside its `SKILL.md` with
`policy.allow_implicit_invocation: false`. Verified in Codex's docs and read in its source: the
skill is dropped from every model-facing surface, and `$skill-name` still reaches it. Codex warns
and ignores a file it cannot parse, and an ignored file means implicit invocation is quietly back
on, so a test asserts the emitted payload line for line rather than trusting the write. The file is
inert on the other four hosts, which ignore unknown files inside a skill directory.

**opencode: documented, not emitted.** `permission.skill.<name>: "deny"` removes a skill from the
model's list, which opencode documents. That a human can still invoke a denied skill is only true
in its source, not in its docs, and it is the half the design depends on: if a release ever filters
the slash-command list by the same permission, every user-invoked skill becomes unreachable by
anyone. A documented gap beats an undocumented guarantee whose failure is silent and total.

**Mistral Vibe: no route.** Its only related key, `user-invocable: false`, is the opposite switch.

- **Cost accepted:** fifteen near-identical files, one per user-invoked skill, each a two-line
  payload under the four comment lines that explain why it exists, because Codex reads the policy
  per skill directory. A generator-side loop would hide them from the
  `--check` gate that keeps the committed tree honest.

## 23. v0.1.0 on npm

Date: 2026-09-18

`npx agentspine` now resolves. The version matters beyond convenience: decision 21 emits a workflow
that installs `agentspine@<version>` to run its own review tooling, so until agentspine was
published, that pack shipped a red step. The pin is written at scaffold time, which makes the CI contract
between the workflow, the `pr-ci-review` skill and the poster immovable until someone re-scaffolds.

Amended by decision 32: a re-scaffold skips a workflow that already exists, so it does not move the
pin, while a re-run with `--packs ci-review` still updates the skill, which can then outrun the
tooling the workflow pins. Only deleting the workflow first, or editing it by hand, moves the pin.

Published as `0.1.0` rather than `1.0.0`: the flag set is a public API from here (decision 10), the
CI record's `schema_version` is its own contract, and three of the five tools are still wired from
their documentation rather than from a run anyone has watched (Codex, opencode and Cursor; the
matrix names them). `0.1.0` says that honestly.

**Verified before publishing**, from the packed tarball installed into a throwaway prefix rather
than from the working tree: 95 files including `dist/`, every template, the seven reviewer agents
and the fifteen Codex policy files; every emitted `.sh` still executable; then a real scaffold of a
fresh repository with all five packs, `doctor` reporting the git-safety hook actually blocking its
probe, `--check` clean on what had just been written, `agentspine review schema` emitting parseable
JSON Schema, and `.agents/scripts/worktree-create.sh` creating a worktree. A package that installs
but cannot scaffold would have been invisible to the test suite, which runs from source.

## 24. Windows, and one fewer symlink

Date: 2026-09-18

Two changes to how the shared tree reaches a tool, from opposite directions.

**The symlink fallback decision 3 promised.** That decision accepted Windows as the cost of
symlinks and said detection and a fallback were required, with `doctor` catching a bad setup.
Neither was built: on a host that refuses `symlinkSync`, `init` threw, and a tool reading through
that path found nothing. The link now falls back to copying the shared tree and the outcome says
which one you got; `--check` treats a faithful copy as equal to the link, since the drift gate
would otherwise fail forever on exactly the machines that needed the fallback, while a copy whose
content differs is still drift. `doctor` gains a per-tool skills check, because a path resolving to
nothing is invisible from the tool's side: it loads no skills and says nothing. Verified by forcing
`symlinkSync` to throw `EPERM` the way Windows does.

**Cursor no longer needs a link.** Its docs now list `.agents/skills/` as a project-level path
alongside `.cursor/skills/` (read 2026-09-18, recorded in the matrix), so `.cursor/skills` is no
longer emitted and Cursor joins Codex, opencode and Vibe on the native side: four of five. Nothing
documents how Cursor treats one skill reachable through two roots, and not emitting the link means
never finding out.

- **Cost accepted:** the copy fallback is a second real copy of the shared tree on Windows, which
  is the drift this project exists to prevent. It is the lesser failure: drift is visible in a diff,
  where a skill that silently never loads is not.

## 25. The name

Date: 2026-09-18

`agentspine`. The first publish of `agent-init` was refused by npm: *"Package name too similar to
existing package agentinit"*. The registry compares names with punctuation collapsed, so every
`agent-<word>` candidate whose collapsed twin exists is refused, and so is the reverse. That rule
disqualified `agentwire`, `agentfile`, `agentscaffold`, `agentsinit`, `polyagent`, `agentforge` and
`agentbridge`, each of which has a hyphenated or collapsed twin already on the registry, and it
makes `init-agents` unwise for a different reason: `agents-init` exists, so a name people hear
spoken could land them on someone else's package.

`agentspine` is one word, so there is no hyphen to misremember; nothing similar is registered in
either spelling; and the metaphor is the product, one spine every agent reads from.

- **Caught by the review, not by me:** the sweep rewrote file *contents* and never renamed *files*,
  so `plan.utils` pointed at `templates/.../agentspine.js` while the template on disk was still
  `agent-init.js`. Every scaffold with opencode would have thrown `ENOENT`. Two things hid it: the
  all-tools test never asserted the exit status, so a crashed run still passed its file
  assertions, and the CI drift gate only checked `--tools claude-code`. Both are fixed here.
- **Cost accepted:** a rename across 46 files, the repository, and the managed-block markers
  (`<!-- agentspine:start -->`). Markers are the one part a user's repository keeps, so a later
  rename would orphan the blocks in every scaffolded repo and leave `init` unable to find what it
  wrote. Nothing was published under the old name, so this is the last cheap moment to do it.
- **Rejected:** `@alexisbalayre/agent-init`. Scoped names skip the similarity check and would have
  published immediately, at the price of an install line nobody repeats from memory.

## 26. Releases are cut by a tag, and the tarball check became a script

Date: 2026-09-21

0.1.1 ships one change a scaffolded repository will notice: the git-safety policy no longer blocks
pushing a release tag from the trunk. Everything else merged since 0.1.0 — the identity gate, the
audit hardening — never leaves this repository. A release that thin is only worth cutting if
cutting one is cheap, so this decision is mostly about making it cheap.

**The verification decision 23 described in prose is now `scripts/verify-package.sh`.** That
paragraph recorded what was done by hand before the first publish: pack, install into a throwaway
prefix, scaffold a fresh repository, probe the hooks, re-check for drift. Written down that way it
was the step most likely to be skipped under time pressure, and it guards the one failure the test
suite structurally cannot see — the suite runs from source, every user runs the tarball. It takes
four seconds, so it runs on every pull request rather than only at a release.

**Publishing authenticates with OIDC, not a stored token.** This repository already refuses to
keep the private fingerprint list in the tree; a long-lived npm token is a larger version of the
same object. The publish job holds a short-lived credential, and npm attaches provenance tying the
published tarball to the workflow run that built it.

**The tag push is what the git-safety fix in #22 made possible**, and the release procedure had to
be written to match what that fix actually permits. The first draft said `npm version patch` and
`git push origin main --follow-tags`, and both halves were wrong: `npm version` commits to the
checked-out branch, and the trunk takes no commits; `--follow-tags` pushes the trunk alongside the
tag, which is a direct push to the trunk and is blocked, correctly, by a second guard the fix never
touched. The version bump belongs in the release pull request like any other change, leaving the
trunk with nothing to do but carry the tag. Verified against the policy: `git push origin v0.1.0`
and `git push origin --tags` pass from the trunk, `git push origin main --follow-tags` is blocked,
and so is a tag push whose tag does not exist yet — the policy recognises one by resolving the ref,
so the tag has to be created in its own command first.

**The gate steps live in `.github/actions/`, called by both workflows.** release.yml claims to run
every gate ci.yml runs, and the first draft made that claim by re-typing them, which is the
two-copies-must-agree shape this repository already refuses elsewhere. Composite actions rather
than a reusable workflow, because a reusable workflow renames the checks to `ci / test` and
`ci / shell`, and main's ruleset requires `test` and `shell`: the fix for a drift risk would have
quietly made the trunk unmergeable.

The review workflow's header also claimed agentspine "is not published yet" as a reason to build
the review tooling from the base branch rather than install it. That has been false since 0.1.0.
The reason that survives is the one that was always doing the work: here the review tooling is the
code under review, so building the pull request's own `src/` would hand untrusted code a job
holding the review token.

- **Cost accepted:** a tag push now publishes. A mistyped tag puts a version on the registry that
  cannot be unpublished after 72 hours. The guards catch a tag that disagrees with `package.json`
  and a version with no changelog entry, which is the common shape of the mistake, not every shape
  of it.
- **Cost accepted:** trusted publishing needs one-time configuration on npmjs.com that is
  invisible from this repository. Until it exists the workflow fails at the final step, having
  already run every gate. Loud, and nothing published — the right way round.

## 27. The hook reads commands, not text

Date: 2026-09-21

git-safety matched its rules against the command as one string. A string cannot tell running a
command from naming one, and the policy's own subject matter is commands, so the failure mode was
not exotic: writing the release procedure into `CONTRIBUTING.md` was blocked, and so was the
commit that recorded it. Decision 26 was written around that block, through a message file.

The rules now read the commands the line would run. An awk pass splits on `;`, `|`, `&` and
newlines while tracking quotes and backslash escapes, a middle step unwraps `bash -c`, and each
rule anchors to the start of a command rather than matching anywhere inside one. Rules name a
subcommand and step over git's global options on the way to it.

Two things this is not. It is not a shell: one level of runner unwrapping, no nested command
substitution, a fixed list of wrapper words, and a line of a heredoc that begins with a forbidden
command is still read as that command. And it is not applied to the `rm -rf /` rule, which still
matches the whole line, because the two errors do not cost the same. Blocking a command that
merely names a force push costs a retry. Missing one that empties the disk costs the disk.

**This overturns a decision the hook contract had already recorded.** `CONTRACT.md` named literal
matching a known limitation and called it deliberate, on the grounds that a parser disagreeing
with the user's real shell is a bypass rather than an inconvenience. That objection was right on
the mechanism and wrong on the price. The first version of this parser proved the mechanism: it
read commands only where the line began with `git`, so `sudo git push origin main`,
`exec`, `nohup`, `timeout 5`, `command`, `time` and a `bash -c` payload with anything before the
git call all walked through rules the blunt string match had always caught. Five false blocks
traded for eight bypasses is not a fix.

So the objection is answered rather than dropped, as a rule the file now has to keep: **the
parser must never be more permissive than the string match was.** Wrapper words are stepped over,
a runner's payload is unquoted before it is read, and the body of a command substitution is
collected and read as commands -- which closes two holes the string match never covered. The
table of wrapped commands in `test/claude-code-adapter.test.ts` is what holds the file to the
rule; it was written by running the old policy and the new one against the same list.

The rule had to be applied twice. A second review pass found the same mistake one level further
out: the parser had learned about wrappers and about runners but not about one in front of the
other, so `exec bash -c "..."` walked through, and `eval` had been dropped on the way. Each round
came from asking the same question — what does the blunt version catch that this does not — which
is the question the table now asks on every run. A parser replacing a string match should
expect to answer it more than once.

The same change fixed a hole nobody had noticed. Rules looked for the subcommand immediately after
`git`, so `git -C <path> push origin main` matched nothing and pushed the trunk unchallenged. The
over-match and the under-match were the same bug seen from two sides: a regex over prose standing
in for knowing what the line runs.

- **Cost accepted:** a hook policy now depends on awk and sed as well as jq. Both are POSIX, and
  awk was already used by `quality-gate.sh` -- a policy, not an adapter -- but this puts a second
  interpreter in the path of every bash call. `CONTRACT.md` and the README now say so, since a
  machine missing either would lose the hook rather than fail loudly.
- **Cost accepted:** the splitter is a parser, and parsers have edge cases a regex does not. The
  ones known are written above rather than left to be discovered; the table of cases in
  `test/claude-code-adapter.test.ts` is where a new one gets added.

## 28. Claude Code's agents are a rendered copy, for the keys only it reads

Date: 2026-10-05

Decision 8 ships agents with the intersection of frontmatter and symlinks one directory into three
tools. Decision 21 then moved reviewer model tiers out of frontmatter and into the spawn, because a
spawn can name a model. A spawn cannot name an effort. The template this pack is ported from now
runs its opus-tier reviewers and its validators at `effort: high`, and the only place Claude Code
reads that from is the agent's own frontmatter.

The key cannot go in the shared manifest. opencode documents that an agent option it does not know
is passed to the provider as a model option, so `effort: high` there is not ignored, it is sent,
with an effect nobody here has observed. Cursor does not document what it does with one. Both are
recorded in the matrix, read 2026-10-05.

So `.claude/agents/` is no longer a link. The scaffolder renders it: each shared manifest, plus the
lines `CLAUDE_AGENT_FRONTMATTER` in `src/plan.utils.ts` lists for it. Today that is `effort: high`
on `review-correctness`, `review-security` and `review-validator`. opencode and Cursor still get
the link, and the shared manifests still carry `name` and `description` only. A re-scaffold
replaces the link an earlier version left, instead of writing through it into the shared tree.

Model tiers stay at the spawn (decision 21). They could move into the same table now, but the
spawn-time rule also covers hosts that get no rendered copy, and one rule is easier to keep than
two. Decision 21's remark that reviewers would otherwise inherit "the orchestrator's sonnet" is
dated: the orchestrator runs on Opus 5.5 from this change, and the rule stands for the sonnet-tier
reviewers, which would otherwise be promoted.

Not chosen: setting the level for the whole run through the workflow's `settings`. It reaches CI
only, raises the orchestrator and every sonnet reviewer with it, and costs more than the template
it claims to match.

- **Cost accepted:** each reviewer's body exists twice in a scaffolded repository, and an edit to
  `.agents/agents/` no longer reaches Claude Code. Both directories are generator-owned and
  `--check` compares every manifest the templates ship against each, so an edit to one cannot go
  unnoticed, but "edit once, every tool sees it" is no longer true of agents on Claude Code.
- **Cost accepted:** a manifest renamed or removed in a later version leaves its old copy in
  `.claude/agents/`, where Claude Code keeps loading it and `--check` does not look. The directory
  is also where a project keeps its own agents, so the scaffolder does not delete what it did not
  just write. A link could not hold leftovers.
- **Cost accepted:** the three reviewers run at a different effort on Claude Code than on opencode
  and Cursor. The matrix says so; nothing emulates the key.

## 29. Tracking the October 2026 template's skills

Amended by decision 36: `resolving-merge-conflicts` is back, from the template's own rewrite.

Date: 2026-10-18

The template has refreshed its skills from upstream (mattpocock/skills) again and written two of
its own. They come across with decision 18's substitutions: the project map instead of
`.claude/project.env`, `.agents/scripts/` instead of `scripts/`, "invoke the `x` skill" instead of
one host's Skill tool, and a fallback wherever a step assumes subagents.

**Refreshed in place.** One-line clarifications to `diagnosing-bugs`, `grilling`, `handoff`,
`implement`, `tdd`, `wayfinder` and `pr-description`, whose Merge Danger section takes upstream's
fields. Decision 19's rule that a repository's own PR template wins still holds. The wizard's
`template.sh` takes the template's fixes: values are written single-quoted and read back intact,
the env file is written through a symlink rather than replacing it, and a closed stdin at a prompt
fails the wizard instead of carrying on with an empty answer. The template creates the file `0600`
but keeps an existing one's mode, so a `.env` copied from a checked-in example stays `0644` with a
secret in it; replacing the file had tightened it as a side effect. Here every write takes group
and other access off the file, or the symlink's target, before writing.

**`resolving-merge-conflicts` is retired**, as upstream retired it (`daa01d8`, "No longer needed").

- **Cost accepted:** a re-scaffold never deletes a skill directory, and `--check` compares only
  what the templates ship, so a repository scaffolded earlier keeps
  `.agents/skills/resolving-merge-conflicts/` until someone removes it.

**`retro` goes into `thinking`, `implement-spec` into `planning`.** Both are user-invoked, so each
carries `agents/openai.yaml` (decision 22). `retro` names `review-retro`, `review-changes` and
`pr-ci-review` only as asides that hold where those are installed, like `tdd`'s pointer to
`codebase-design` in decision 18, so `thinking` stays standalone. Claude Code is the one host whose
transcript location is recorded in the matrix; elsewhere `retro` asks the user where the session's
transcript is.

The template's `implement-spec` ends on its CI review, which a repository scaffolded here has only
with the `ci-review` pack. Where `.github/workflows/claude-code-review.yml` is absent, the skill
runs `review-changes` locally instead and fixes that review's important findings the same way.

**`planning` now requires `review`.** `implement-spec` invokes `pr-description` and
`review-changes` on its main path, not as an aside, so a `planning` pack without them would dangle.

- **Rejected:** a step that runs the review only if the `review` pack happens to be installed. It
  turns the review into the step a smaller install silently skips.
- **Cost accepted:** `--packs planning` now also installs `review`, and with it `.agents/agents/`
  and the seven reviewer agents on the hosts that take them.

**Not taken in here:** the template's worktree-removal script (decision 30) and its
review-pipeline changes (decision 31). Each is its own port.

## 30. Removing a worktree without losing its branch

Amended by decision 33: a worktree on a branch outside the prefix is kept, a name is checked, and
only a pull request into the default branch counts as shipped.

Date: 2026-10-18

The template now ships the reverse of `worktree-create.sh`, and it comes into core beside the other
two as `.agents/scripts/worktree-remove.sh <name>...`. `worktree-clean.sh` answers a different
question: it sweeps every prefixed worktree whose remote branch is gone and removes it with
`--force`, uncommitted files included. Remove takes names, never forces, and deletes a branch only
when no commit is lost:

- A worktree with uncommitted or untracked files, or on a detached HEAD, is kept. Ignored files go
  with it.
- Only `<prefix>/` branches are touched, and the tip is read from `refs/heads/`, so a same-named
  tag cannot stand in for it. The branch goes once a merged pull request shipped that tip (a squash
  merge leaves it off the trunk, so only the forge can say) or once origin's copy holds every
  commit.
- Origin's copy is deleted only on the merged-PR path, under a lease on the merged tip, so origin
  refuses the delete if the branch moved after the fetch. A failed fetch keeps every branch: a
  stale remote-tracking ref could vouch for commits the remote no longer has.

Each rule has a test that was watched failing with the rule broken. The lease's test moves
origin's branch from inside the stubbed `gh` lookup, which runs between the fetch and the delete.

- **Config from `.agents/worktree.env`**, as for the other two, instead of the template's
  `.claude/project.env`.
- **`gh` is optional.** The template's repository always has it; a scaffolded one may not, or may
  not be on GitHub. When `gh` gives no answer, the merged-PR check vouches for nothing, origin's
  copy is the only evidence, and the message says `gh` could not say rather than that no PR
  shipped the branch.

- **Cost accepted:** "did this ship" is a question for GitHub. In a repository without a working
  `gh`, or on another forge, a squash-merged branch is kept until someone deletes it by hand. That
  costs a `git branch -D` and loses nothing.
- **Cost accepted:** three worktree scripts where two used to cover the job. The `AGENTS.md`
  bullet now says clean force-removes, so the difference is visible where an agent picks one.

## 31. Tracking the October 2026 template's review pipeline

Date: 2026-10-18

The template's review changes since decision 28 come in, adapted to agentspine's three-job
workflow and global tooling install:

- `@claude review` reads `full`, a depth (`quick`, `deep`) and reviewer areas from the comment. A
  quick or area-restricted round is **partial**: the preflight never takes one as the prior, so
  the next round covers what it skipped. It sets no `claude-review` status, even when it fails: a
  partial success would turn the last complete review's red green, and a partial failure its green
  red, which no later partial pass could clear. Setting failure on a partial pass that died was
  tried first and reverted for that reason; its 😕 reaction is the failure's only sign.
- The poster hands back a reaction for the comment (🚀, 👍 when partial, 👎, 😕), and the workflow
  clears its earlier ones.
- A `review-spec` reviewer holds the change against the issue it closes. Its findings never carry
  a suggestion and are never auto-fixed, because issue text on a public repository is anyone's.
- The metrics record splits spend by model, records the request and the denied tool calls.
- The model's permissions are locked in managed settings, Bash runs in a sandbox, and credentials
  are scrubbed from its shell.
- Every hand-off file moves under the runner's temp.
- CI reviewers are told the review is static and the checkout carries no project dependencies.

**Decision 21's containment was half the story.** "The containment is the token" holds for what
reaches GitHub: the model's job still holds a read-only token, and the poster's job holds the
write scopes. It did not hold for the runner. The allowlist admitted `git grep`, whose `-O` runs a
command, and `git diff*`, which matches `git difftool`, which runs one too. The skill's own
`allowed-tools` (`Bash(git *)`, `Bash(gh *)`) widened it further while the skill ran. All of that
sat on a runner whose environment carried the Claude OAuth token. Now:

- `allowManagedPermissionRulesOnly` makes the managed rules the only ones that count.
- The verbs are the read-only ones the protocol names.
- The sandbox refuses writes outside the checkout and Claude Code's per-user temp directory, and any
  host but `api.github.com`, and fails the run rather than start without itself.
- The scrub strips the credentials it recognises from the model's shell, so they stay out of
  anything it could print into the record. It leaves the job's read-only `GH_TOKEN`, which `gh`
  needs.

`Bash(gh api repos/*)`, which decision 21 kept because the orchestrator read comment threads
through it, goes: gh bundles short flags (`-if body=x` is a POST), so no deny rule can hold it
read-only. The orchestrator reads steering from `gh pr view --json reviews,comments` instead.

**The hand-off files had a hole of their own.** Both jobs check out the PR head, and the files
lived in the checkout. A fork could commit `posted.json` as a symlink the poster's write would
follow. Worse, it could commit a `review-output/structured-output.json` of its choosing, which
the poster would read as the review's verdict whenever the review died before uploading its own.
Every hand-off path is now under `runner.temp`, and a test asserts none is relative.

Adapted, not copied:

- **The reaction is posted by the poster job**, which gains `issues: write`. The model's job keeps
  a read-only token, so it cannot react. The template's single job reacts even when the PR closed
  before the review started; here `post-review` is skipped with the review, so that comment gets
  no reaction.
- **No 👀 of agentspine's own.** The template dropped its acknowledgement because the Claude GitHub
  app reacts to any `@claude` mention. agentspine passes the workflow token and never needs the
  app, so that 👀 is there only when a repository installed it. An acknowledgement here would need
  a write token before the review starts, which is a fourth job spent on feedback.
- **`schema_version` 3 is agentspine's numbering.** The template spread these fields over its
  versions 3 to 6. agentspine never shipped those intermediate shapes, so one bump covers them, and
  `review-retro` documents agentspine's numbers.
- **`review-changes` gets `review-spec` too.** The agent ships in the `review` pack, and without a
  roster row there it would only run under the Claude-only CI path.

Not taken:

- **Template #16** scopes the template's `.claude/rules` loaders. agentspine emits no
  `.claude/rules`.
- **Template #27**, the planted-regression recall eval. Its cases replay the template's own PRs, so
  it measures that repository's pipeline, not the one agentspine emits.
- **Template #28** runs the review tooling from its own directory, because node and tsx read the
  working directory's `package.json` and `tsconfig.json`, and from the PR checkout those are the
  PR's. agentspine's tooling is a global npm install run by its own path, and this repository's
  dogfood builds it into a base-branch worktree under `RUNNER_TEMP` (decision 26), so neither
  reads the checkout's files. The template's pre-checkout copy of the tooling is unnecessary for
  the same reason.

Costs accepted:

- **Two permission lists to keep in step.** The skill's `allowed-tools` serve a local run; the
  workflow's managed settings serve CI and ignore the former. A verb the skill starts using under
  CI must be added to the lock, or it is refused. A refusal is not silent: it lands in the record's
  `permission_denials`, which `review-retro` reads.
- **Every round installs bubblewrap and socat** and relaxes Ubuntu's AppArmor restriction on
  unprivileged user namespaces, on a runner that is discarded afterwards.
- **Inline review threads and their resolution are out of the orchestrator's reach under CI.**
  `gh pr view --json reviews,comments` returns reviews and conversation comments, not thread state.
- **A comment on a closed PR gets no verdict reaction**, as above.

The Claude Code facts the lock rests on are recorded in the capability matrix, read 2026-10-18.

## 32. Following the review action's releases

Date: 2026-10-18

The template now bumps its pinned actions daily with Dependabot (its #35-#40). The
`claude-code-action` pin also fixes which Claude Code the CI review runs, because the action
bundles it, and the action releases within minutes of each Claude Code release. A weekly bump would
leave the review a week behind.

**Both copies of the workflow move in one pull request.** The review workflow exists here as the
template the `ci-review` pack emits and as the copy `scripts/render-review-workflow.mjs` renders
from it, and `workflow-sync.test.ts` fails when they differ. Dependabot's documentation names only
`.github/workflows` for GitHub Actions. Its source scans every `*.yml` in any other directory it is
given (`github_actions/lib/dependabot/github_actions/file_fetcher.rb:166-180`, dependabot-core
`de71a59`), so `directories` lists `/`, `/templates/github/workflows` and `/.github/actions/*`.
`group-by: dependency-name` makes each bump one pull request across all three.

- Dependabot authors as `49699333+dependabot[bot]@users.noreply.github.com`, which joins
  `.github/allowed-authors.txt`. GitHub commits its changes as `noreply@github.com`, already listed.
- **Cost accepted:** the review is owner-only and skips Dependabot's pull requests, as the
  template's does. The first review after merging a bump is that bump's real test.

**The pack emits no `dependabot.yml`.** The README gives the snippet that moves the action pins
daily instead. Decision 23 assumed a re-scaffold moves the pins too, but the scaffolder skips a
workflow that already exists (`src/plan.utils.ts`, "already present; never overwritten"). A pin
moves only when someone edits the workflow, or deletes it and re-scaffolds with `--packs ci-review`
(packs come from the command line alone); the README gives the steps.

- **Rejected:** writing one with `ci-review`. The file may already exist in the user's `.github/`,
  and a daily stream of pull requests is that repository's policy to choose.
- **Cost accepted:** a repository that neither adds the snippet nor touches the workflow reviews
  on the Claude Code it was scaffolded with.

**The bumps.** `claude-code-action` v1.0.251 (its `bun.lock` pins the agent SDK at 0.3.301, which
is Claude Code 2.1.301), `checkout` v7, `setup-node` v7, `upload-artifact` v7 and
`download-artifact` v8, in the emitted workflow and in this repository's CI. The template is still
on `upload-artifact` v4. It moves here so both artifact actions are on current majors. The action's
restored-config list is unchanged at v1.0.251, still without `AGENTS.md`, so the restore step stays.

`setup-node` caches npm on its own from v5 when `package.json` names npm as its package manager.
The emitted workflow runs in the user's checkout, so that `package.json` is theirs. Its review
jobs install nothing from that lockfile, and setup-node's README recommends turning the cache off
in workflows holding sensitive credentials, so every `setup-node` step sets
`package-manager-cache: false`. This differs from the template, which caches its own tooling's
lockfile on purpose.

## 33. `worktree-clean.sh` folds into `worktree-remove.sh --merged`

Amended by decision 35: a merged head that descends from the tip counts as shipping it.

Date: 2026-10-18

The template retired `worktree-clean.sh` for `worktree-remove.sh --merged`, and agentspine follows.
Clean force-removed every prefixed worktree whose remote branch was gone, uncommitted files
included, and left the local branch behind. A forge that deletes a branch on merge makes "gone"
the common case, so it was the script most likely to lose work. `--merged` takes the worktrees
whose tip a merged pull request shipped, and applies remove's rules to each.

Three holes in remove come with it, each with a test watched failing:

- The prefix check ran after `git worktree remove`, so a clean worktree another tool made under
  `.worktrees/`, on a branch of its own, was removed. It now runs first, and keeps that worktree.
- A name was not checked, so `../../sibling` removed a worktree outside `.worktrees/`. Remove and
  create now take letters, digits, `.`, `_` and `-` only, never a leading `.` or `-`. The `--merged`
  glob skips dot-named directories, so a leading dot would make a worktree it never visits.
- Any merged pull request counted, including a stacked one merged into its parent's branch, whose
  commits had not reached the trunk. Only a pull request into the default branch counts now.

- **The default branch comes from the forge**, through `gh repo view`, instead of the template's
  `GIT_TRUNK`. agentspine keeps the trunk in the `AGENTS.md` project map, which a shell script
  should not parse, and a new `worktree.env` key would not reach the copies already written, since
  that file is never overwritten. "Did this ship" is GitHub's question either way, asked through
  the same `gh`.

- **Cost accepted:** a repository scaffolded earlier keeps its `worktree-clean.sh`, since
  re-scaffolding deletes nothing, as with `resolving-merge-conflicts`. Its `AGENTS.md` bullet
  stops naming the script once a re-scaffold rewrites the managed block.
- **Cost accepted:** in a repository whose trunk is not its default branch, no pull request into
  the trunk counts as shipped, so a squash-merged branch is kept until someone deletes it by hand.
- **Cost accepted:** a tip that a merged pull request holds only as an ancestor of its head, as
  after the forge's "Update branch" or an accepted suggestion, does not count as shipped. `--merged`
  keeps that worktree and says to pull and retry. Counting an ancestor would need the merged head
  locally, which a squash merge whose branch the forge deleted never provides.

## 34. Sandboxed commands cannot rewrite `.agents/` on Claude Code

Date: 2026-10-18

Every hook reads its policy from `.agents/hooks/`, and the turn-end gate reads its commands from
`.agents/quality.toml`. Claude Code runs hooks outside its sandbox, with the user's full access,
and the sandbox protects `.claude/settings.json` but not the scripts it names under `.agents/`. A
sandboxed command could rewrite a policy or a gate command, and the next hook would run it
unsandboxed. Codex makes a top-level `.agents` directory read-only on its own. The template never
had the hole, since its hooks live in `.claude/hooks`, which Claude Code's sandbox protects.

**`.claude/settings.json` denies sandboxed writes to `./.agents`**, through
`sandbox.filesystem.denyWrite`. It is emitted whenever Claude Code is a target, `--skip-hooks`
included: Claude Code loads skills from `.agents/skills` through the `.claude/skills` link when it
is one, and the other four tools load theirs from `.agents/skills` directly. It does nothing until
the user turns the sandbox on, and the deep merge keeps the user's own entries beside it.

- **Rejected:** an `Edit(./.agents/**)` deny rule. Claude Code adds it to `denyWrite` as well, but
  it also stops Claude's Edit tool, which `adapt-to-project` uses to write `quality.toml` and
  `worktree.env`, and which `retro` uses to add a policy or a gate command.
- **Rejected:** moving the hooks to `.claude/hooks`, as the template does. Every tool's adapter
  runs the same policy files from `.agents/` (decisions 3 and 4), and `quality.toml` would stay
  there anyway.
- **Rejected:** a `./**/.agents` entry, to reach the `.agents/` of a worktree nested in the
  checkout. Claude Code skips a `denyWrite` entry holding a wildcard on Linux and WSL2.

- **Cost accepted:** a sandboxed `git checkout`, `pull` or `rebase` that must replace a file under
  `.agents/` fails with `unable to unlink old`, and Claude offers to rerun it outside the sandbox.
  A sandboxed `npx agentspine` cannot write `.agents/` either. The Edit tool and the user's own
  terminal are unaffected.
- **Cost accepted:** the entry covers the checkout the session runs in. A session in the main
  checkout can still write `.worktrees/<name>/.agents/`, as it can that worktree's
  `.claude/settings.json`: Claude Code protects its own files in the working directory and the
  directories above it, not below.
- **Cost accepted:** a deny reaches the path a write resolves to, so a directory that `.agents/`
  links into needs its own entry. A scaffolded `.agents/` holds real directories. This repository
  links four of them into `templates/agents/` and denies that path too, held by
  `test/repo-settings.test.ts`.

- **Not closed here:** the gate runs the project's own tooling, which reads files a sandboxed
  command can still write: linter and type-checker configs, the `package.json` script behind
  `pnpm typecheck`, the `build.rs` behind `cargo check`, and the `node_modules/.bin` entry behind
  `npx tsc`. Those paths are the project's to deny.
- **Cursor** has a sandbox but no setting that denies a write inside the workspace, which the
  matrix records as a gap. opencode and Mistral Vibe run commands without one.

**git-safety reads `GIT_TRUNK` from `.env` as data.** It used to source the file, on every Bash
call and outside the sandbox, and `.env` sits at the project root, outside `.agents/`. It now
takes the value on the last `GIT_TRUNK=` line, with or without `export`: up to the closing quote
when the value is quoted, up to the first whitespace when it is not. Nothing else in the file
runs, and a file it cannot read leaves the trunk at `main` rather than ending the policy, which
would turn off every rule. Only the first 64 KiB is read: Claude Code lets the call through when a
`PreToolUse` hook outlasts its timeout (capability matrix, "Hook interfaces"), 5 seconds here, and
the unbounded read took 8 seconds on a sparse 1 GiB `.env` on macOS.

- **Rejected:** denying `./.env` as well. It is per-machine config that the `wizard` skill and
  the project's own tooling write.
- **Cost accepted:** a sandboxed command can still change which branch git-safety guards, by
  writing `GIT_TRUNK` into `.env` or making the file unreadable.
- **Cost accepted:** a `.env` that sets `GIT_TRUNK` with shell syntax, such as
  `GIT_TRUNK=$DEFAULT_BRANCH`, now hands git-safety that text, not its value. A `GIT_TRUNK` line
  past the first 64 KiB is not read, and one that crosses that byte is cut short there.
- **Cost accepted:** a sandboxed process can still hold the read of `.env` past the hook's
  timeout, with a Linux write lease on the file or a FIFO put in its place after the `-f` test,
  and Claude Code then lets the call through. So can any file a hook reads that the sandbox can
  write. `"onFailure": "block"` would close it, but makes every failing or timed-out hook block the
  call, against the adapters' rule of failing open (decision 12).

## 35. Tracking the December 2026 template's hooks and scripts

Date: 2026-12-05

The template moved a long way between its #49 (`c925186`), the last commit decisions 29 to 33
tracked, and its #303 (`29b8b4b`). Its shell hooks and scripts became subcommands of a Rust binary,
`claude-hooks`, fetched from a release. It grew a lead session that drives worker sessions through
tmux, and it now ships its skills, review agents and hooks as Claude Code plugins. None of that
can be emitted: the output is markdown and POSIX shell (decision 1), and plugins, tmux-driven
sessions and a status line are one host's features. What can come across is the policy the binary
carries, most of which the template first wrote in shell (its #72) before porting it. This decision
takes the hooks and the worktree scripts. The skills and the review pipeline are each their own
port.

**The turn-end gate checks the session's worktree.** A session started in the main checkout that
works in `.worktrees/<name>` had the clean main checkout checked, so its changes never met the
gate. The gate now checks the worktree `AGENT_CWD` sits in when that worktree shares the project's
git directory and is not the project's own checkout. Its commands still come from the project's
own `quality.toml`: the worktree's copy sits below the session's checkout, where a sandboxed command
can write it (decision 34).

- **Which hosts this reaches.** `AGENT_CWD` is the payload's `cwd` on Claude Code, Codex and
  Cursor, and the plugin process's working directory on opencode. Mistral Vibe's adapter sets it to
  the project directory, so there the gate still checks the main checkout. Whether a host's `cwd`
  follows a `cd` the agent ran is not in the capability matrix, and a session that edits a worktree
  through `git -C` or absolute paths without changing directory still has the main checkout checked.

- **Also from the template:** the dirty files reach the commands NUL-separated, since plain `xargs`
  split a name at spaces and failed on a quote, which read as a lint failure. The formatter's
  output is dropped and a failing lint shows its last 40 lines, since every failing turn pays for
  that output in context. The gate count is read before any git call.
- **Cost accepted:** a worktree that changes `quality.toml` is checked with the project's current
  commands until the change merges.
- **Cost accepted:** the commands are trusted but run from the worktree, so the tooling files they
  resolve there (`package.json` scripts, `node_modules/.bin`, linter configs, `build.rs`) are the
  worktree's, which a sandboxed command in the main checkout can write. Decision 34 leaves those
  paths to the project to deny. Inside a worktree that takes a wildcard such as
  `./.worktrees/*/package.json`, which the sandbox applies on macOS and skips on Linux and WSL2
  (capability matrix), and denying all of `./.worktrees` stops the agent working there. On those
  platforms the gap decision 34 left open stays open for worktrees.

**`worktree-create.sh` branches from origin's default branch**, not the checkout's HEAD, which can
be stale or on another branch, and with `--no-track`, so a bare `git push` cannot reach that branch.
The default branch is read from the remote with `git ls-remote --symref`, so creating a worktree
never needs `gh`. A repository with no origin, or an origin with no default branch yet, branches
from HEAD and says so. `implement-spec` branches each ticket off its integration branch, so the
script takes an optional start point and the skill passes `HEAD`.

- **Rejected:** `refs/remotes/origin/HEAD`. A clone sets it once and never updates it, and a
  repository that added its remote later has none.
- **Rejected:** decision 33's `gh repo view`. It would make every create depend on a signed-in
  `gh`, which only the merged-PR question needs.
- **Cost accepted:** an unreachable origin fails the create, as the template's script does, and so
  does a sandbox that blocks the network to origin. Passing `HEAD` as the start point creates one
  offline.
- **Cost accepted:** commits on the local default branch that origin does not have are not in a new
  worktree. Passing the branch's name as the start point includes them.

**`worktree-remove.sh` counts a merged head past the tip.** This reverses the last cost decision
33 accepted. A merged pull request whose head descends from the worktree's tip, because the forge
added a commit (an accepted suggestion, "Update branch"), now counts as shipping it. The head is
fetched by its id when the clone lacks it. Verified 2026-12-05 on this repository: PR #40's branch
is gone, GitHub still holds its head under `refs/pull/40/head`, and a shallow clone fetched that
head by id. origin's copy is deleted while it still sits at that head. Only ids `gh` returns as hex
reach the fetch.

- **`--merged` also drops branches with no worktree**, as the template's script does: a
  `<prefix>/` branch a merged pull request shipped, left behind by a worktree removed by hand or a
  removal that kept the branch. One `gh` cannot answer for is kept, and `--merged` exits 1. Each
  such branch costs one `gh` call, and the pass starts with `git worktree prune`.
- **Cost accepted:** a forge that serves no merged head by its id leaves that worktree kept, as
  before.

**Not taken in:**

- **The binary, the git hooks and the lead.** The pre-commit and pre-push hooks, the `verify`
  stamp a push needs, `gate-lock`, `ensure-deps`, the lead and worker commands, `board` and the
  status line all run `claude-hooks`. Moving typecheck and tests off the turn end to a pre-push
  stamp would also need git hooks, which agentspine does not emit (decision 18); it would be its
  own decision. `ensure-deps` installs lazily, against decision 20's install that fails loudly.
- **`post-compact-state`** (the template's #42, #44, #45) re-injects git and PR state after a
  compaction, on Claude Code's `SessionStart` with the `compact` matcher. That is a fourth event,
  past decision 4's three.
- **`push-gate`** answers `ask`, which no normalised event can return, and reads the lead's approved
  plans. **`frozen-paths`** must refuse an edit before it lands, and the contract has only a
  post-edit event. **`tool-result-size`** fires after every tool and answers with added context,
  both Claude-only (decision 4).
- **`protect-generated`, `validate-file-naming`, `convention-spot-check` and `comment-pruner`**
  changed only to skip worker sessions. Decision 18 already left them out.
- **`pr-size.yml`, `quality.yml` and `pr-state-labels.yml`** are the template's own CI, and the
  first two build the binary. A project's CI is its own. `pr-state-labels.yml` would also need
  labels each repository creates by hand.
- **Three git-safety rules the template has and agentspine does not.** These differences are older
  than this tracking: the template had them at `c925186`.
  - The template's `--force\b` also blocks `--force-with-lease`. A lease refuses to overwrite a
    commit the pusher has not fetched, which is the loss the force rule exists to prevent.
  - It blocks `rm -rf` on any path. Decision 27 weighs a false block against a miss, and that rule
    would refuse `rm -rf node_modules` and every build-output cleanup.
  - Neither guard reads a `gh api` call that writes a ref. Branch protection on the forge is the
    control for that.

  A refspec that starts with `+` and names a feature branch force-pushes it past both guards. Read
  as a force push, it false-blocked a tag push whose name a `date +%Y` substitution builds, because
  the split arguments keep a substitution's text.

The triage behind this decision also found that git-safety let a push name the trunk as a
refspec's destination (`HEAD:main`, `:main`, `+main`, `refs/heads/main`, `heads/main`), a gap
since the first port of the template's guard, which matches all but the last. #46 fixed it apart
from this tracking.

## 36. Tracking the December 2026 template's skills

Date: 2026-12-06

This tracks the template's skills from its #49 (`c925186`) to its #343 (`88c5b7e`). Most of what
changed there is packaging: the template dropped the skills it vendored from upstream for an
upstream plugin, and ships the rest as Claude Code plugins. The skills it stopped vendoring keep
shipping here, in the packs that already hold them. Five changes come across, with decision 18's
substitutions.

**`resolving-merge-conflicts` returns to `engineering`.** Decision 29 retired it because upstream
had. The template has since written its own, `resolve-merge-conflicts`, which this one follows:
commit first, merge origin's trunk rather than rebase a pushed branch, read what both sides meant,
carry a change to where the code moved, ask the user when the intents contradict. It keeps its old
name, so a repository that still holds the directory from before decision 29 gets it replaced
rather than a second copy beside it.

- The template's `unable to unlink old` paragraph applies here: decision 34's sandbox entry
  produces exactly that error when a merge touches `.agents/` on Claude Code. The user runs what
  the sandbox refuses, where the template asks a lead.
- The verify step runs the project map's lint, typecheck and test commands where the template runs
  its binary's `verify`. The old skill's regeneration steps for lockfiles, migrations and other
  generated output stay, in place of the template's `GENERATED_PATHS_REGEX`.
- **Cost accepted:** `--check` now compares a repository's old copy with the new skill when the
  `engineering` pack is installed, so a repository that kept it reports drift until it
  re-scaffolds.

**`address-review-comments` no longer needs the `thinking` pack.** Its step for a design decision
invoked `grilling` and `domain-modeling`, both in `thinking`, which `review` does not require, so
the `review` pack alone shipped a skill that named two skills not there. The step now does the
work itself: one question at a time with a recommended answer, and an ADR-worthy resolution
recorded in the glossary or decision log the project map names. It names the two skills only as
what runs that step where they are installed.

- This is not the step decision 29 rejected, one that a smaller install silently skips: nothing is
  skipped, since the skill does the step without them.
- **Rejected:** `review` requiring `thinking`. It would install fifteen skills to supply one
  question loop.
- The template's other changes to this skill (no reply on a bot's thread, a copy of `REVIEW.md`
  shipped beside it, an important's fix landing with its test) belong to its review pipeline,
  tracked in decision 37.

**`pr-description` compares with origin's trunk, and its view examples move out.** Decision 35's
`worktree-create.sh` branches from origin's default branch without updating the local one, so
`git log <trunk>..HEAD` against a local trunk that lags lists commits that already merged as the
branch's own. The skill fetches the trunk and compares with `origin/<trunk>`, as the template's
does. The examples of each Summary view move to `VIEWS.md`, read when the agent draws one, and the
skill keeps a sentence naming them. The body goes to `mktemp "${TMPDIR:-/tmp}/pr.XXXXXX"`, as in
the template: with `TMPDIR` unset, a bare `mktemp` on macOS falls back to the per-user
`/var/folders/` directory rather than `/tmp` (observed 2026-12-06), which a sandbox may not let
the agent write.

- **Not taken:** the template's body (Goal, What changed, Done copied from the ticket's "Done
  when" items, a `Proof:` line), which assumes a tracker's ticket format, against decision 19's
  rule that a repository's own PR template wins. Nor are its draft-only PRs, its refusal to push,
  or its rule against an attribution footer: each is a project's choice, and the skill already
  defers attribution to the project or the host.

**The `AGENTS.md` block says which instruction wins, and how to remove a worktree.** The template's
precedence list comes across host-neutral: the user's word in the session, then `AGENTS.md` and a
tool's layer over it, then the project's conventions and accepted decisions wherever the project
map places them, then skills, then machine-local notes and memories. Hooks and permission settings
sit under all five: a hook changes in a pull request, never to unblock the agent, and a block is
handed to the user. The worktree bullet adds that the agent never runs `git worktree remove` or
`git branch -D` itself, since `worktree-remove.sh` is what keeps a worktree with unpushed work.
`implement-spec` and `adapt-to-project` each removed a worktree with `git worktree remove`; both
now run the script, then `git branch -d` on the branch it keeps when the commits live on a branch
the script does not count. `adapt-to-project`'s scratch worktree starts from `HEAD`, so its branch
is an ancestor of the checkout and `-d` deletes it; from origin's trunk, which a feature branch may
lack, `-d` refused it as not fully merged, and the block forbids the `-D` git suggests.

- **Cost accepted:** every host loads the block at the start of every session, now some fifteen
  lines longer. A re-scaffold rewrites the block, so existing repositories take it up then.

**`writing-for-agents` takes three refinements.** Pointers must not share a trigger with another
pointer, a leading word too weak to beat the default is fixed with a completion criterion rather
than a louder word, and a description may be imperative but never first or second person. Its
description now names subagents too.

- **Not taken:** the mode-router line, since no skill here reads `$ARGUMENTS` and the capability
  matrix does not record which hosts pass it; the
  `allowed-tools` bullet, which names `review-retro` and would make `thinking` point into
  `ci-review`; and the naming rule that new skills take imperative names, since
  `resolving-merge-conflicts` keeps the name repositories already have.

**Not taken in** from the skills: the `lead` skill and every line addressed to a worker or a lead
(decision 35), and the move of skills into plugins. `adapt-to-project`'s changes follow the
template's own layout (its binary, rule files linked to convention docs, its plugin marketplace).
`ci-and-agent-config` is a checklist for the template's own Rust hooks and CI. `pr-ci-review` and `review-retro` changes, and
`pr-ci-review`'s local mode, whose merge-base with a lagging local trunk has the same exposure as
`pr-description`'s log, go to decision 37.

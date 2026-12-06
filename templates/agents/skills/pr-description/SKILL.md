---
name: pr-description
description: Write a PR title and description (summary, evidence, merge danger) for fast human review, then create or update the PR via gh. Use when asked to draft or rewrite a PR title or body, to open a PR, or when another skill opens a PR. Assumes commits exist on the branch.
---

# Write a PR title and description

If the repository keeps its own PR template (`.github/pull_request_template.md`, or one under `.github/PULL_REQUEST_TEMPLATE/`) or documents a title convention, that wins; use the rest of this skill only for what it leaves open. Otherwise, use this template for the PR body:

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <screenshot/output/failing test run>
  **After:** <screenshot/output/passing test run>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>

Closes <ISSUE>. Part of <PARENT-ISSUE>.
```

> **Tracker:** the tracker steps use whatever issue tracker this session can reach (an
> issue-tracker MCP server or CLI the host has connected). The issue key format comes from the
> project map in `AGENTS.md` or from the ids already in the branch's commits. No tracker? Skip
> step 2 and drop the issue id and the closing line everywhere.

## Sections

Skip all preambles and keep prose brief. Use the domain language from the project's glossary.

### Summary

Pick the smallest view that makes the key point clear: pseudocode, a call tree, a component or file tree, Mermaid, a `diff` of one of them, or a whole block. Place it next to the short text it supports, and keep only the calls, files, props, states and boundaries a reviewer needs. Use one or several, rarely all. [VIEWS.md](VIEWS.md) has an example of each.

### Evidence

Concrete evidence that the change works. Show a before and after.

Screenshots are S-tier, when the environment is set up for it and the change is visual.

Execution-based evidence is A-tier. Test results, console output. Show the exact test that now fails and passes, using pseudocode.

### Merge Danger

Describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. A PR that is cheap to roll back is lower risk. Changes that involve destructive actions or hard-to-reverse decisions are one-way doors.

The blast radius is the potential impact or scope of the changes introduced by this PR. Consider all possibilities. Examples are layout shift, breakages for consumers, mobile responsiveness, etc.

## Workflow

1. **Gather context** (run together):

   The trunk is the repository's default branch (the project map in `AGENTS.md` names it); substitute it below.

   ```sh
   git fetch origin <trunk>
   git branch --show-current                                   # MUST NOT be the trunk; abort if it is
   git log origin/<trunk>..HEAD --pretty=format:'%h %s%n%b'    # commits on this branch
   git diff origin/<trunk>...HEAD --stat                       # changed files + churn
   gh pr view --json number,url,state,title,body 2>/dev/null   # non-zero exit = no PR yet
   ```

   Compare with origin's copy of the trunk: a worktree branches from it and the local trunk can lag behind, which would list commits already merged as this branch's. Read the diff for the key files (`git diff origin/<trunk>...HEAD -- <path>`); on large diffs lean on `--stat` plus the important files.

2. **Ground in the tracker (read-only).** Grep branch + commit subjects for issue ids in the project's key format (e.g. `[A-Z]+-\d+`, or `#\d+` on GitHub Issues). If found, fetch the issue and its parent for the problem, the intent, and the canonical link. Read only: never create or modify an issue here. No id: derive from diff + commits.

3. **Draft title + body together.** Title per [Title format](#title-format); body to a temp file (`mktemp "${TMPDIR:-/tmp}/pr.XXXXXX"`: with `TMPDIR` unset, a bare `mktemp` on macOS writes to a per-user directory a sandbox may not allow) per the template and [Sections](#sections), obeying [Body rules](#body-rules). For an existing PR, treat the current title and body as a draft, not a constraint.

4. **Create or update the PR.** Show the drafted **title** and **body** + the exact `gh` command; quick confirm before running (notifies reviewers + CODEOWNERS) unless told to just do it.

   ```sh
   git rev-parse --abbrev-ref --symbolic-full-name @{u} 2>/dev/null || git push -u origin "$(git branch --show-current)"
   # update existing; pass --title only if it changes:
   gh pr edit <number> --body-file <tmp> [--title "<drafted title>"]
   # or create new:
   gh pr create --base <trunk> --title "<drafted title>" --body-file <tmp>
   ```

   Report the PR URL.

## Title format

Communicate *what changed and why* at a glance, specific enough that a reviewer can predict the diff. GitHub auto-appends ` (#NNNN)` on merge; do not write it yourself.

```
<type>(<scope>): <summary> (<ISSUE>)
```

- **`<type>`**: dominant intent of the diff.

  | Type       | Use for                                     |
  | :--------- | :------------------------------------------ |
  | `feat`     | New feature or capability                   |
  | `fix`      | Bug fix                                     |
  | `refactor` | Code restructuring with no behaviour change |
  | `docs`     | Documentation only (includes ADRs)          |
  | `test`     | Adding or updating tests                    |
  | `chore`    | Build config, dependencies, tooling         |
  | `perf`     | Performance improvement                     |

  Mixed diff: pick the user-visible win, mention the rest in the Summary.
- **`<scope>`**: optional but usually present. Lowercase kebab, naming the component or area touched. Take the scopes the project already uses from recent PR titles (`gh pr list --state merged --limit 30`). Multi-scope `(api,db)` only when both are non-trivial. Drop the scope when the change is repo-wide.
- **`<summary>`**: imperative present tense, lowercase first word, no trailing period. Proper nouns keep their case (`PostgreSQL`, `GitHub`, `ADR-0014`); double quotes around identifiers are fine.
- **`(<ISSUE>)`**: most specific tracker id (slice over spec); drop entirely if none. Follow-ups with no ticket: `(follow-up to #NNNN)`.

**Lint:**

- No em-dash (`—` / `–`). Hyphen, colon, or rephrase.
- No trailing period; no capital after the colon (proper nouns excepted).
- ≲ 80 chars including `(<ISSUE>)`; if over, trim adjectives, not specificity.
- Reject generic verbs (`update`, `improve`, `change`, `various`). Strong fix-title names cause, surface, impact: `fix(api): race condition in cache invalidation that caused 502s under load`, not `fix bug`.

**Worked examples:**

| Diff shape                          | Title |
| :---------------------------------- | :---- |
| FE + API slice tied to a ticket     | `feat(admin): rename and soft-archive a workspace (ABC-2509)` |
| Targeted backend bug, no ticket     | `fix(db): resolve ambiguous "id" in admin list/detail reads` |
| Docs/ADR landing ahead of impl      | `docs: add ADR-0014 per-workspace retention policies + Retention Policy glossary term` |
| Follow-up to a prior PR             | `docs: scrub em-dashes from ADR-0014 (follow-up to #1287)` |
| Repo-wide change, no scope          | `feat: collapse the user-role enum to admin and member (ABC-2504)` |

## Body rules

- **No em-dash** (`—` / `–`). Hyphen or colon.
- **No hardcoded hostnames/URLs.** Derive from config; link tracker issues by id/URL only.
- **Tracker auto-link + auto-close.** The title's `(<ISSUE>)` links the ticket. End the body with `Closes <ISSUE>.` so the slice ticket auto-transitions to Done on merge, where the tracker supports closing keywords. For spec context add `Part of <PARENT-ISSUE>` (non-closing; links only). Magic words must appear in the PR description, not in a comment. Omit `Closes` only when the PR has no tracker id.
- **Attribution follows the project.** Add an agent-attribution footer only when the project or the host requires one; this skill adds none of its own.

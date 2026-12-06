---
name: resolving-merge-conflicts
description: Resolve git merge conflicts. Use when a merge, pull, rebase or cherry-pick stops on a conflict, or a PR reports conflicts with its base.
---

# Resolve merge conflicts

Always resolve the conflict: finish with both sides' intent in the tree. Never `--abort`.

## 1. Bring the trunk in

Commit your work, `git fetch origin`, then `git merge origin/<trunk>` (the project map in `AGENTS.md` names the trunk). Once a branch is pushed, merge: a rebase rewrites commits others have read and needs a force push.

`unable to unlink old '<path>': Operation not permitted` is a sandbox refusal, not a conflict. Git may still have changed the other files while `HEAD` stayed put. With your work committed beforehand, those changes are all leftovers: `git restore .`, delete the untracked files the merge added, and confirm `git status` lists nothing. `restore` can report a file the sandbox hides from reads and still restore the rest. Then hand the user the merge command to run outside the sandbox.

A merge that completes with `warning: unable to unlink '<path>'` left a file the trunk deleted: never stage it, and ask the user to delete it.

## 2. Resolve each file

`git status` lists the unmerged paths. For each, read what both sides meant before editing: `git log --merge -p -- <path>`, the commit messages, the PRs (`gh pr view`) and the issues they reference.

- **Both changes stand** unless they contradict. Taking one side whole drops the other's work.
- **Moved or deleted code:** carry the other side's change to where the code went.
- **Contradiction:** when the two intents cannot both hold and the issue does not settle it, ask the user and leave the merge in progress. Do not invent a third behaviour.
- **Generated files** are regenerated, never merged by hand. When the generator cannot run here, ask for it to be run; the file stays unresolved until then.
  - Lockfiles (`package-lock.json`, `yarn.lock`, `poetry.lock`, `uv.lock`, `Cargo.lock`, `go.sum`, ...): merge the manifest first, take either side of the lockfile whole, then regenerate it with the project's package manager (its install command usually does it).
  - Generated migrations and their metadata (journals, snapshots): drop this branch's generated migration, re-run the generator against the merged schema, then format its output. Never hand-edit a migration journal or checksum.
  - Any other generated artifact (codegen stubs, generated API references, schema diagrams): re-run its generator against the merged sources.

During a rebase, "ours" is the branch you replay onto and "theirs" is your own commit.

Done when `git status` shows no unmerged path and `git grep -nE '^(<<<<<<<|>>>>>>>)'` finds no marker you introduced.

## 3. Verify

Commit (`git commit --no-edit` for a merge, `git rebase --continue` for a rebase, until every commit is replayed), then run the project's lint, typecheck and test commands (the project map names them): a clean resolution can still break the build. A failure that already exists on the trunk is not the merge's: check the trunk before spending time on it.

Done when those commands pass on the commit that holds the resolution, or fail only as the trunk does. A failure the merge caused is part of the conflict: fix it and run them again.

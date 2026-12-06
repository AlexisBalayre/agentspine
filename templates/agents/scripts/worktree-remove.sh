#!/usr/bin/env bash
# Remove worktrees made by worktree-create.sh, and their branches when no work is lost.
#   .agents/scripts/worktree-remove.sh <name>...  ->  removes .worktrees/<name> and its branch
#   .agents/scripts/worktree-remove.sh --merged   ->  the same for every worktree whose tip a merged
#                                                     pull request shipped, and every such <prefix>/
#                                                     branch left with no worktree
# A worktree with uncommitted or untracked files, a detached HEAD, or a branch outside <prefix>/
# is kept; ignored files (.env, node_modules) go with it. Its branch is deleted once a pull request
# merged into the default branch shipped its tip, as its head or an ancestor of it (and origin's
# copy too, while still at that head), or once origin's copy holds every commit; otherwise it is
# kept. A failed fetch keeps every branch. --merged exits 1 when the fetch fails, removing nothing,
# or when gh cannot answer for a worktree or branch, which it keeps. The merged-PR check needs an
# authenticated `gh`.
# Branch prefix comes from .agents/worktree.env (default: feature).
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

# shellcheck disable=SC1091
[ -f .agents/worktree.env ] && . .agents/worktree.env
PREFIX="${WORKTREE_BRANCH_PREFIX:-feature}"

USAGE="Usage: .agents/scripts/worktree-remove.sh <name>... | --merged"
[ $# -gt 0 ] || { echo "$USAGE" >&2; exit 1; }
MERGED_ONLY=0
for ARG in "$@"; do
  [ "$ARG" != "--merged" ] || MERGED_ONLY=1
done
[ "$MERGED_ONLY" = 0 ] || [ $# -eq 1 ] || { echo "$USAGE" >&2; exit 1; }
STATUS=0

# A stale origin ref could vouch for commits the remote no longer has, so without a fresh fetch
# every branch is kept.
FETCHED=1
git fetch --prune --quiet origin || { FETCHED=0; echo "Fetch failed: keeping every branch" >&2; }
[ "$FETCHED" = 1 ] || [ "$MERGED_ONLY" = 0 ] || exit 1

# Only a PR into the default branch shipped anything: one merged into another feature branch, as
# a stacked PR is, has not reached it yet.
TRUNK=""
[ "$FETCHED" = 1 ] && TRUNK=$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name || true)

# Prints the head of a PR merged into the default branch that holds the tip $2 of branch $1: the
# tip itself, or a descendant when commits were added on the forge (a suggestion, an update from
# the base). Prints nothing when no merged PR holds it, and fails when gh cannot answer. gh's
# stderr stays visible, since only its error says why it could not answer.
merged_head() {
  local oids oid
  oids=$(gh pr list --head "$1" --base "$TRUNK" --state merged --json headRefOid --jq '.[].headRefOid') || return 1
  for oid in $oids; do
    case "$oid" in '' | *[!0-9a-f]*) continue ;; esac
    git cat-file -e "$oid^{commit}" 2>/dev/null || git fetch --quiet origin "$oid" 2>/dev/null || continue
    if git merge-base --is-ancestor "$2" "$oid"; then
      echo "$oid"
      return 0
    fi
  done
}

# Deletes branch $1 at tip $2 once a merged PR shipped it, that PR's head given as $3 (empty when
# none did), and origin's copy too while it still sits at that head; or once origin's copy holds
# every commit. Otherwise keeps it; $4 is 1 when gh answered.
drop_branch() {
  local branch=$1 tip=$2 head=$3 checked=$4 remote_tip
  remote_tip=$(git rev-parse -q --verify "refs/remotes/origin/$branch" || true)
  if [ -n "$head" ]; then
    git branch -D "$branch"
    if [ "$remote_tip" = "$head" ]; then
      # The lease has origin refuse the delete if the branch moved since the fetch.
      git push --quiet --force-with-lease="refs/heads/$branch:$head" origin --delete "refs/heads/$branch" ||
        echo "Kept origin/$branch: delete refused (see git's error above)" >&2
    elif [ -n "$remote_tip" ]; then
      echo "Kept origin/$branch: it moved past the merged tip" >&2
    fi
  elif [ -n "$remote_tip" ] && git merge-base --is-ancestor "$tip" "$remote_tip"; then
    git branch -D "$branch"
  elif [ "$checked" = 1 ]; then
    echo "Kept branch $branch: no merged PR shipped it, and it has commits origin does not hold" >&2
  else
    echo "Kept branch $branch: it has commits origin does not hold, and gh could not say whether a merged PR shipped them" >&2
  fi
}

if [ "$MERGED_ONLY" = 1 ]; then
  set --
  for DIR in .worktrees/*/; do
    [ -d "$DIR" ] && set -- "$@" "$(basename "$DIR")"
  done
fi

for NAME in "$@"; do
  # worktree-create.sh holds names to the same rule. No leading dot: the glob above skips those.
  case "$NAME" in
    '' | -* | .* | */* | *..* | *[!A-Za-z0-9._-]*)
      echo "Skipped '$NAME': not a worktree name (letters, digits, . _ - only; no leading . or -)" >&2
      continue ;;
  esac
  WORKTREE_DIR=".worktrees/$NAME"
  if [ ! -d "$WORKTREE_DIR" ]; then
    echo "Skipped $NAME: no worktree at $WORKTREE_DIR" >&2
    continue
  fi

  if ! BRANCH=$(git -C "$WORKTREE_DIR" branch --show-current 2>/dev/null); then
    echo "Kept $WORKTREE_DIR: git cannot read it as a worktree" >&2
    continue
  fi
  if [ -z "$BRANCH" ]; then
    echo "Kept $WORKTREE_DIR: detached HEAD, whose commits no branch may hold" >&2
    continue
  fi
  # Before the removal: .worktrees/ can also hold worktrees other tools made, on branches of
  # their own.
  case "$BRANCH" in
    "$PREFIX"/*) ;;
    *) echo "Kept $WORKTREE_DIR: $BRANCH is not a $PREFIX/ branch" >&2; continue ;;
  esac

  TIP=$(git rev-parse "refs/heads/$BRANCH")
  # A squash merge leaves the tip off the trunk, so only the forge knows it shipped. Without a
  # working gh that question gets no answer, and only origin's own copy can vouch for the branch.
  CHECKED=0
  HEAD_OID=""
  if [ "$FETCHED" = 1 ] && [ -n "$TRUNK" ] && HEAD_OID=$(merged_head "$BRANCH" "$TIP"); then
    CHECKED=1
  fi
  if [ "$MERGED_ONLY" = 1 ] && [ -z "$HEAD_OID" ]; then
    if [ "$CHECKED" = 1 ]; then
      echo "Kept $WORKTREE_DIR: no PR merged into $TRUNK holds its tip" >&2
    else
      echo "Kept $WORKTREE_DIR: gh could not say whether a merged PR shipped its tip" >&2
      STATUS=1
    fi
    continue
  fi

  # No --force: git refuses a worktree with uncommitted or untracked files.
  if ! git worktree remove "$WORKTREE_DIR"; then
    echo "Kept $WORKTREE_DIR" >&2
    continue
  fi
  echo "Removed $WORKTREE_DIR"
  [ "$FETCHED" = 1 ] || continue

  # A commit made in the worktree since the lookup is the branch's too, and no PR shipped it.
  NOW=$(git rev-parse "refs/heads/$BRANCH")
  [ "$NOW" = "$TIP" ] || { TIP=$NOW; HEAD_OID=""; }
  drop_branch "$BRANCH" "$TIP" "$HEAD_OID" "$CHECKED"
done

# A branch whose worktree went by hand, or whose removal kept the branch, has no worktree left to
# list it, so --merged also drops those a merged PR shipped. The prune comes first: an entry whose
# directory is gone still names a worktree, and git refuses to delete a branch one holds.
if [ "$MERGED_ONLY" = 1 ]; then
  git worktree prune
  # fd 3, so gh and git inside the loop cannot read the list.
  while read -r BRANCH WORKTREE <&3; do
    [ -z "$WORKTREE" ] || continue
    TIP=$(git rev-parse "refs/heads/$BRANCH")
    if [ -z "$TRUNK" ] || ! HEAD_OID=$(merged_head "$BRANCH" "$TIP"); then
      echo "Kept branch $BRANCH: gh could not say whether a merged PR shipped it" >&2
      STATUS=1
      continue
    fi
    [ -n "$HEAD_OID" ] || continue
    echo "Removing branch $BRANCH: no worktree, and a merged PR shipped it"
    drop_branch "$BRANCH" "$TIP" "$HEAD_OID" 1
  done 3< <(git for-each-ref --format='%(refname:lstrip=2) %(worktreepath)' "refs/heads/$PREFIX/")
fi
exit "$STATUS"

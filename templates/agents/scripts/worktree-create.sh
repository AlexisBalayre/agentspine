#!/usr/bin/env bash
# Create an isolated worktree for one change, on its own branch, with dependencies installed.
#   .agents/scripts/worktree-create.sh <name> [<start-point>]
#     ->  .worktrees/<name> on branch <prefix>/<name>, from <start-point> or origin's default branch
# Branch prefix and install command come from .agents/worktree.env.
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

# shellcheck disable=SC1091
[ -f .agents/worktree.env ] && . .agents/worktree.env
PREFIX="${WORKTREE_BRANCH_PREFIX:-feature}"

NAME="${1:?Usage: .agents/scripts/worktree-create.sh <name> [<start-point>]}"
START="${2:-}"
case "$START" in
  -*) echo "Error: '$START' is not a start point." >&2; exit 1 ;;
esac
# worktree-remove.sh holds names to the same rule, so it can remove whatever this creates.
case "$NAME" in
  '' | -* | .* | */* | *..* | *[!A-Za-z0-9._-]*)
    echo "Error: '$NAME' is not a worktree name (letters, digits, . _ - only; no leading . or -)." >&2
    exit 1 ;;
esac
WORKTREE_DIR=".worktrees/$NAME"
BRANCH="$PREFIX/$NAME"

if [ -d "$WORKTREE_DIR" ]; then
  echo "Error: worktree '$WORKTREE_DIR' already exists." >&2
  exit 1
fi

# From origin's default branch, not the checkout's HEAD, which may be stale or on another
# branch. Read from the remote itself, so creating a worktree never needs the forge's CLI.
# --no-track: a branch tracking the default branch would aim a bare `git push` at it.
BASE=HEAD
if [ -n "$START" ]; then
  BASE="$START"
elif git remote get-url origin >/dev/null 2>&1; then
  if ! HEADS=$(git ls-remote --symref origin HEAD); then
    echo "Error: cannot reach origin to branch from its default branch; retry once it answers." >&2
    exit 1
  fi
  TRUNK=$(printf '%s\n' "$HEADS" | sed -n 's|^ref: refs/heads/\(.*\)[[:space:]]HEAD$|\1|p')
  if [ -n "$TRUNK" ]; then
    git fetch --quiet origin "+refs/heads/$TRUNK:refs/remotes/origin/$TRUNK"
    BASE="refs/remotes/origin/$TRUNK"
  else
    echo "origin has no default branch yet: branching from HEAD." >&2
  fi
else
  echo "No origin remote: branching from HEAD." >&2
fi

mkdir -p .worktrees
git worktree add --no-track "$WORKTREE_DIR" -b "$BRANCH" "$BASE"

# A fresh worktree has no installed dependencies. A failed install leaves the worktree in
# place for inspection but exits non-zero, so an agent cannot mistake it for a ready one.
if [ -n "${WORKTREE_INSTALL:-}" ]; then
  if ! (cd "$WORKTREE_DIR" && sh -c "$WORKTREE_INSTALL"); then
    echo "Error: install command failed in $WORKTREE_DIR: $WORKTREE_INSTALL" >&2
    exit 1
  fi
fi

echo ""
echo "Worktree created:"
echo "  Directory: $WORKTREE_DIR"
echo "  Branch:    $BRANCH"
echo ""
echo "cd $WORKTREE_DIR"

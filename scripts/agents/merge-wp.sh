#!/bin/sh
# Merge a work-package branch into the current branch only when GitHub's CI passed on the merged result
# (scripts/test-merge.mjs; --local runs the checks here instead), and a branch touching security-sensitive paths has an approving review
# (.agent-reports/reviews/<branch>.md ending in "VERDICT: APPROVE" for the branch head). Never pushes.
# Usage: scripts/agents/merge-wp.sh <branch> [--local]
exec node "$(dirname "$0")/merge-wp.mjs" "$@"

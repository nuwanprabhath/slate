#!/usr/bin/env bash
# Runs a command (the nightly fuzz soak) on a GitHub Linux runner inside a cgroup capped below the runner's
# 16 GB with no swap, and logs memory once a minute.
#
# Without the cap, a soak that outgrows the runner's memory swaps until the runner agent stops answering:
# GitHub then reports "The hosted runner lost communication with the server" about an hour in and keeps no
# log after the moment it stalled (nightly #52, #70, #77, #78). With it, the kernel kills the test worker
# that overran, vitest names its file, the job fails with its log, and the samples show who held the memory.
#
# Usage: scripts/ci/memory-capped.sh <command> [args...]   (MEMORY_CAP overrides the 13G cap)
set -uo pipefail

cap=${MEMORY_CAP:-13G}

(
  while sleep 60; do
    echo "::group::memory $(date -u +%H:%M:%S)"
    free -m
    ps -eo rss=,etime=,args= --sort=-rss | head -5 | awk '{ printf "%6d MB %10s ", $1 / 1024, $2; $1 = ""; $2 = ""; print substr($0, 3, 160) }'
    echo "::endgroup::"
  done
) &
sampler=$!
trap 'kill "$sampler" 2>/dev/null' EXIT

# systemd-run needs root to create the scope; the command itself runs as the runner user again. `sudo -E`
# keeps the job's environment (SLATE_FUZZ_*, MALLOC_ARENA_MAX), but sudo's secure_path replaces PATH, which
# would lose setup-node's node and npm, so PATH is passed explicitly. OOMPolicy=continue: systemd's default
# for a scope stops the whole unit when the kernel kills one process in it, so vitest never got to report
# which file's worker was killed (nightly run 48288002125, seed 80).
sudo -E systemd-run --scope --quiet -p MemoryMax="$cap" -p MemorySwapMax=0 -p OOMPolicy=continue -- \
  sudo -E -u "$(id -un)" env "PATH=$PATH" "$@"

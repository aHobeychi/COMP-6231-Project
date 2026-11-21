#!/usr/bin/env bash
# Feature 2 demo: SIGKILL a worker mid-question (a real crash, no graceful shutdown).
# Default target: the worker that has held its current job the longest.
set -euo pipefail
NS="${NS:-wikibot}"
K="kubectl -n ${NS}"

POD="${1:-}"
if [ -z "${POD}" ]; then
  POD=$($K exec deploy/toolbox -- python -m wikibot.tools.ops busy-worker) || {
    echo "no worker is busy; ask a question first (tip: make llm-mode MODE=stub gives ~3 s per step)"; exit 1; }
fi
echo "killing ${POD} (force, grace 0)"
$K delete pod "${POD}" --grace-period=0 --force
echo "watch the dashboard: the job should be re-claimed by another worker in ~10 s"

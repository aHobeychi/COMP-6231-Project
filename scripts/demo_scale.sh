#!/usr/bin/env bash
# Feature 1 demo: same benchmark at 1 and 3 workers, stub LLM so we measure the
# system, not OpenRouter's latency. Restores the previous LLM mode afterwards.
set -euo pipefail
NS="${NS:-wikibot}"
K="kubectl -n ${NS}"
N="${BN:-60}"
C="${BC:-20}"

prev=$($K get deploy worker -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="LLM_MODE")].value}' || true)
restore() {
  echo "--- restoring LLM mode (${prev:-from .env secret}) and 3 workers"
  if [ -n "${prev}" ]; then $K set env deploy/worker "LLM_MODE=${prev}"; else $K set env deploy/worker LLM_MODE-; fi
  $K scale deploy/worker --replicas=3
}
trap restore EXIT

$K set env deploy/worker LLM_MODE=stub
$K exec deploy/toolbox -- python -m wikibot.tools.bench_scale --reset --report >/dev/null
$K exec deploy/toolbox -- python -m wikibot.tools.ops cache-clear

for n in 1 3; do
  echo "=== ${n} worker(s)"
  $K scale deploy/worker --replicas="${n}"
  $K rollout status deploy/worker --timeout=5m
  sleep 3
  $K exec deploy/toolbox -- python -m wikibot.tools.bench_scale --n "${N}" --concurrency "${C}" \
     --label "${n}-worker" --llm stub
done

echo
$K exec deploy/toolbox -- python -m wikibot.tools.bench_scale --report

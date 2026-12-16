#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

config=${1:?usage: scripts/run-knee.sh <A|C>}
case "$config" in
  A|C) ;;
  *) echo "config must be A or C" >&2; exit 1 ;;
esac

stamp=$(date -u +%Y%m%dT%H%M%SZ)
run="knee-${config}-${stamp}"
mkdir -p results/raw results/summary

idle_json=$(ls -t results/summary/idle-${config}-*.json | head -1)
idle_p99=$(node -e "const fs=require('node:fs');const j=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.p99Ms));" "$idle_json")

docker compose up -d postgres
docker compose build api >/dev/null
CONFIG="$config" docker compose up -d --no-deps --force-recreate api

for _ in $(seq 1 60); do
  if curl -fsS http://localhost:3000/readyz >/dev/null; then
    break
  fi
  sleep 1
done
curl -fsS http://localhost:3000/readyz >/dev/null || {
  docker compose logs api >&2
  exit 1
}
sleep 2

{
  echo "run=$run"
  echo "kind=knee-ramp"
  echo "config=$config"
  echo "deadline=25s"
  echo "ramp=10-200rps-over-120s-hold-20s"
  echo "pre_vus=${PRE_VUS:-default}"
  echo "max_vus=${MAX_VUS:-default}"
  echo "started_at=$stamp"
  echo "git_commit=$(git rev-parse HEAD)"
  echo "kernel=$(uname -sr)"
  echo "cpu_count=$(nproc)"
  echo "mem_total=$(free -h | awk '/^Mem:/ {print $2}')"
  echo "k6=$(k6 version | head -1)"
  echo "docker=$(docker --version)"
  echo "api_image=$(docker image inspect kleya-api:latest --format '{{.Id}}')"
} >"results/summary/${run}.meta.txt"

set +e
extra_env=()
if [ -n "${PRE_VUS:-}" ]; then
  extra_env+=(-e "PRE_VUS=$PRE_VUS")
fi
if [ -n "${MAX_VUS:-}" ]; then
  extra_env+=(-e "MAX_VUS=$MAX_VUS")
fi
k6 run \
  --out "json=results/raw/${run}.json" \
  --summary-export "results/raw/${run}.summary.json" \
  -e CONFIG="$config" \
  -e DEADLINE=25s \
  "${extra_env[@]}" \
  load/ramp.js
k6_status=$?
set -e

node scripts/analyze-k6.mjs \
  "results/raw/${run}.json" \
  --phase load \
  --load-seconds 150 \
  --bin 5 \
  --idle-p99 "$idle_p99" \
  --summary "results/raw/${run}.summary.json" \
  --json "results/summary/${run}.json" \
  --csv "results/summary/${run}.csv" \
  | tee "results/summary/${run}.txt"

docker compose logs --no-log-prefix api >"results/summary/${run}.api.log"

echo
echo "k6 exit: ${k6_status}"
echo "files: results/summary/${run}.*"
if [ "$k6_status" -ne 0 ]; then
  exit "$k6_status"
fi

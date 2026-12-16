#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib-cloud.sh"
cd "$REPO_ROOT"

mode=${1:?usage: scripts/run-cloud.sh <idle|knee|plateau> <A|C> [2|25]}
config=${2:?usage: scripts/run-cloud.sh <idle|knee|plateau> <A|C> [2|25]}
case "$mode" in
  idle|knee|plateau) ;;
  *) echo "mode must be idle, knee, or plateau" >&2; exit 1 ;;
esac
case "$config" in
  A|C) ;;
  *) echo "config must be A or C" >&2; exit 1 ;;
esac

deadline="25s"
seconds=""
phase="idle"
script="load/idle.js"
load_seconds=""
rate=""
skip=0
if [ "$mode" = knee ]; then
  phase="load"
  script="load/ramp.js"
  load_seconds=150
elif [ "$mode" = plateau ]; then
  seconds=${3:?usage: scripts/run-cloud.sh plateau <A|C> <2|25>}
  case "$seconds" in
    2|25) ;;
    *) echo "deadline must be 2 or 25" >&2; exit 1 ;;
  esac
  deadline="${seconds}s"
  phase="load"
  script="load/plateau.js"
  load_seconds=90
  rate=${RATE:?set RATE to 3 x measured cloud C0 (e.g. RATE=360)}
  if [ "$config" = A ]; then
    skip=5
  fi
fi

case "$mode" in
  idle)
    run="cloud-idle-${config}-$(date -u +%Y%m%dT%H%M%SZ)"
    ;;
  knee)
    run="cloud-knee-${config}-$(date -u +%Y%m%dT%H%M%SZ)"
    ;;
  plateau)
    run="cloud-plateau-${config}-${seconds}s-$(date -u +%Y%m%dT%H%M%SZ)"
    ;;
esac
stamp=$(date -u +%Y%m%dT%H%M%SZ)

idle_p99=""
probe_threshold=""
if [ "$mode" != idle ]; then
  idle_json="$(ls -t results/summary/cloud-idle-${config}-*.json | head -1)"
  idle_p99="$(node -e "const fs=require('node:fs');const j=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.p99Ms));" "$idle_json")"
  probe_threshold="$(node -e "process.stdout.write(String(${idle_p99} * 1.5))")"
fi

# Config A queues requests up to the 10 s pool timeout, so k6 needs enough
# pre-allocated VUs to avoid dropped_iterations.
pre_vus=${PRE_VUS:-}
max_vus=${MAX_VUS:-}
if [ "$mode" = knee ] && [ "$config" = A ]; then
  pre_vus=${pre_vus:-3000}
fi
if [ "$mode" = plateau ] && [ "$config" = A ]; then
  if [ "$seconds" = 25 ]; then
    pre_vus=${pre_vus:-$((rate * 10 + 300))}
  else
    pre_vus=${pre_vus:-$((rate * 2 + 300))}
  fi
fi

idle_duration=120

echo "Switching EKS API to Config ${config}..."
kubectl -n kleya set env deployment/api CONFIG="$config" >/dev/null
kubectl -n kleya rollout restart deployment/api >/dev/null
kubectl -n kleya rollout status deployment/api --timeout=180s >/dev/null
sleep 2
pod="$(kubectl -n kleya get pod -l app=api -o jsonpath='{.items[0].metadata.name}')"
echo "API pod ${pod} is ready"

host="$(api_hostname)"
if [ -z "$host" ]; then
  echo "API LoadBalancer hostname is empty" >&2
  exit 1
fi
base_url="http://${host}"
for _ in $(seq 1 30); do
  if ssh_load "curl -fsS -m 2 http://${host}/readyz" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
ssh_load "curl -fsS -m 2 http://${host}/readyz" >/dev/null

api_image_id="$(kubectl -n kleya get pod "$pod" -o jsonpath='{.status.containerStatuses[0].imageID}')"
node_instance_type="$(stack_output NodeInstanceType)"
load_instance_type="$(stack_output LoadInstanceType)"
load_id="$(stack_output LoadInstanceId)"
load_zone="$(aws ec2 describe-instances --instance-ids "$load_id" --query 'Reservations[0].Instances[0].Placement.AvailabilityZone' --output text)"
load_kernel="$(ssh_load "uname -sr")"
load_cpu="$(ssh_load "nproc")"
load_mem="$(ssh_load "free -h | awk '/^Mem:/ {print \$2}'")"
load_k6="$(ssh_load "cd /home/ec2-user/kleya && ./k6 version | head -1")"
node_os="$(kubectl get nodes -o jsonpath='{.items[0].status.nodeInfo.osImage}')"
node_kernel="$(kubectl get nodes -o jsonpath='{.items[0].status.nodeInfo.kernelVersion}')"

{
  echo "run=${run}"
  if [ "$mode" = knee ]; then
    echo "kind=knee-ramp"
  else
    echo "kind=${mode}"
  fi
  echo "setup=eks"
  echo "stack=${STACK_NAME}"
  echo "cluster=${CLUSTER_NAME}"
  echo "cluster_version=$(stack_output KubernetesVersion)"
  echo "node_instance_type=${node_instance_type}"
  echo "node_count=1"
  echo "api_replicas=1"
  echo "api_host=${pod}"
  echo "api_image=${api_image_id}"
  echo "postgres_image=postgres:17-alpine"
  echo "load_instance_type=${load_instance_type}"
  echo "load_instance_id=${load_id}"
  echo "load_zone=${load_zone}"
  echo "endpoint=${base_url}"
  echo "config=${config}"
  echo "deadline=${deadline}"
  case "$mode" in
    idle) echo "duration_seconds=${idle_duration}" ;;
    knee)
      echo "ramp=10-200rps-over-120s-hold-20s"
      echo "load_seconds=${load_seconds}"
      ;;
    plateau)
      echo "rate=${rate}"
      echo "load_seconds=${load_seconds}"
      ;;
  esac
  echo "pre_vus=${pre_vus:-default}"
  echo "max_vus=${max_vus:-default}"
  if [ "$mode" != idle ]; then
    echo "idle_p99_ms=${idle_p99}"
    echo "probe_threshold_ms=${probe_threshold}"
    echo "skip_seconds=${skip}"
  fi
  echo "started_at=${stamp}"
  echo "git_commit=$(git rev-parse HEAD)"
  echo "load_kernel=${load_kernel}"
  echo "load_cpu_count=${load_cpu}"
  echo "load_mem_total=${load_mem}"
  echo "load_k6=${load_k6}"
  echo "node_os=${node_os}"
  echo "node_kernel=${node_kernel}"
} >"results/summary/${run}.meta.txt"

remote_cmd="cd /home/ec2-user/kleya && mkdir -p results/raw && ./k6 run --quiet --out json=results/raw/${run}.json --summary-export results/raw/${run}.summary.json -e BASE_URL=${base_url} -e CONFIG=${config} -e DEADLINE=${deadline}"
if [ -n "$pre_vus" ]; then
  remote_cmd+=" -e PRE_VUS=${pre_vus}"
fi
if [ -n "$max_vus" ]; then
  remote_cmd+=" -e MAX_VUS=${max_vus}"
fi
if [ "$mode" = plateau ]; then
  remote_cmd+=" -e RATE=${rate}"
fi
remote_cmd+=" ${script}"

echo "Running ${run} against ${base_url}..."
mkdir -p /tmp/opencode
set +e
ssh_load "$remote_cmd" >"/tmp/opencode/${run}.log" 2>&1
k6_status=$?
set -e
echo "k6 exit: ${k6_status}"
tail -5 "/tmp/opencode/${run}.log" || true

ssh_load "cd /home/ec2-user/kleya && cat results/raw/${run}.summary.json" >"results/raw/${run}.summary.json"
ssh_load "cd /home/ec2-user/kleya && gzip -c results/raw/${run}.json" >"results/raw/${run}.json.gz"
gzip -t "results/raw/${run}.json.gz"
gzip -dc "results/raw/${run}.json.gz" >"results/raw/${run}.json"
rm -f "results/raw/${run}.json.gz"
ssh_load "cd /home/ec2-user/kleya && rm -f results/raw/${run}.json results/raw/${run}.summary.json"

args=(
  "results/raw/${run}.json"
  --phase "$phase"
  --summary "results/raw/${run}.summary.json"
  --json "results/summary/${run}.json"
  --csv "results/summary/${run}.csv"
)
if [ "$mode" != idle ]; then
  args+=(--load-seconds "$load_seconds" --bin 5 --idle-p99 "$idle_p99")
fi
if [ "$mode" = plateau ]; then
  args+=(--skip "$skip")
fi

set +e
node scripts/analyze-k6.mjs "${args[@]}" | tee "results/summary/${run}.txt"
analysis_status=${PIPESTATUS[0]}
set -e

kubectl -n kleya logs "$pod" >"results/summary/${run}.api.log" 2>/dev/null || true

echo
echo "k6 exit: ${k6_status}"
echo "analysis exit: ${analysis_status}"
echo "files: results/summary/${run}.*"
if [ "$k6_status" -ne 0 ]; then
  exit "$k6_status"
fi
if [ "$analysis_status" -ne 0 ]; then
  exit "$analysis_status"
fi

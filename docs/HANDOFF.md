# Kleya — session handoff

**Last updated:** 2026-12-17  
**Repo:** <https://github.com/arnavsx3/kleya>  
**Local:** `~/Projects/kleya`  
**Branch:** `main`, clean and pushed  
**Current state:** **M1, M2, and M3 are closed.** M3 was measured on EKS in `us-east-1` (1 × `m7i-flex.large` node, 1 API replica, separate `m7i-flex.large` load host), and the stack is **torn down and verified clean**. Cloud `C₀ = 120 RPS`; the four 360 RPS plateaus, cloud chart, cloud Grafana check, cost per 1M successful requests, and README/PLAN/resume bullets are all done and pushed. The local Docker Compose stack is still up (API Config A). An AWS account audit on 2026-12-17 found no hourly-billed resources in any opted-in region, and all leftover storage-only resources from other projects were deleted; the account was swept clean (see §5.1). The only outstanding items are unrelated resume tasks in §8.

Read [`PLAN.md`](PLAN.md) first — it is the source of truth for scope and measurement. This file is the current state and the next session's checklist.

---

## 1. What Kleya is

A small Express/Postgres service that **refuses work instead of collapsing**. Past the knee, extra load adds latency, not throughput. Kleya caps admitted work at what Postgres can serve and returns `429 + Retry-After` for the rest.

- Handler runs `SELECT pg_sleep(0.2)` and **holds the connection for the whole request**. Service time is `L = 200 ms`, so arithmetic capacity is `25 / 0.2 = 125 RPS`.
- Real capacity `C₀` is measured, not assumed.
- Genre: overload/degradation. Cassian is interruption, Bix is regional failure.

---

## 2. What is done

### Service

Files: `src/config.ts`, `src/db.ts`, `src/metrics.ts`, `src/app.ts`, `src/index.ts`.

- Express + TypeScript, Node 24.
- Postgres via `pg`, pool size 25.
- Pool is **warmed at boot**: all 25 connections opened and held.
- `idleTimeoutMillis: 0`, `keepAlive: true`.
- Endpoints:
  - `GET /work` — 200 after 200 ms, or 429/5xx.
  - `GET /healthz`
  - `GET /readyz`
  - `GET /metrics`
- Config **A**: no admission counter; pool `connectionTimeoutMillis: 10000`; queue wait timeout returns 503.
- Config **C**: shared in-flight counter, cap 25; over cap returns `429` with `Retry-After: 1`; pool timeout is a 2 ms backstop.
- C releases the DB connection **before** decrementing the in-flight counter. This is deliberate: invariant `counter >= connections in use`.
- No query cancellation is wired to client disconnect. This is deliberate — otherwise Config A's queue never fills.
- Work responses get `Cache-Control` implicitly absent; ETag and `x-powered-by` are disabled.

**Important pg-pool gotcha:** `connectionTimeoutMillis` also applies to brand-new TCP connections, not only queue waits. A 2 ms value at construction makes warm-up impossible. The pool boots with 10 s, warms all 25, then `installRuntimePoolTimeout()` changes it to 2 ms for Config C. Do not “simplify” this by setting 2 ms before warm-up.

### Metrics

- `http_requests_total{status}`
- `http_request_duration_seconds{status}` histogram
- `in_flight`
- `on_time_goodput_total` (2xx finished within 2 s; use `rate()` for RPS)
- `pg_pool_total_connections`
- `pg_pool_idle_connections`
- `pg_pool_waiting_clients`
- `pg_pool_max_connections`
- `db_pool_timeouts_total`
- `kleya_info{config,pool_size,handler_sleep_ms}`
- prom-client default metrics, prefixed `kleya_`; event-loop lag is `kleya_nodejs_eventloop_lag_seconds`.

A request that closes before finishing is counted as `499` in service metrics.

### Local stack

`docker-compose.yml`:

- API on `localhost:3000`
- Postgres 17 on `localhost:5433` (user/password/db: `kleya`)
- Prometheus on `localhost:9090`, 1 s scrape interval
- Grafana on `localhost:3001`, anonymous admin, Prometheus datasource and Kleya dashboard provisioned

The Grafana dashboard is provisioned and was visually checked in a browser on 2026-12-16 (all six panels render populated data: requests/s by status, on-time goodput, in-flight, Postgres pool, p99, event-loop lag).

### Load harness

Files: `load/lib.js`, `load/idle.js`, `load/ramp.js`, `load/plateau.js`.

- Open loop only.
- `DEADLINE` sets the main request timeout, e.g. `2s` or `25s`.
- Probe is always 25 s, 5 RPS, tagged `phase=probe`.
- Main load is tagged `phase=load`; `CONFIG` is also tagged.
- `http.setResponseCallback(http.expectedStatuses(200))` — 429 and 5xx are not “expected” for p99.
- `ramp.js`: 10 → 200 RPS over 120 s, then 20 s at 200 RPS. Probe runs 120 s past load. Probe scenario pre-allocates all 200 VUs; load scenario takes `PRE_VUS` / `MAX_VUS` env overrides (defaults 100 / 3000).
- `plateau.js`: 90 s at `RATE`, 5 RPS probe 120 s past load. Probe pre-allocates 200 VUs. Load pre-allocates `PRE_VUS` / `MAX_VUS` (defaults from the formula; override via env).
- `idle.js`: 120 s at 5 RPS by default.
- `dropped_iterations == 0` is a threshold; an invalid run is not usable. In Config A, k6 needs enough VUs pre-allocated: queued probes reach ~125 concurrent VUs, and the 25 s A plateau needs ~3800 load VUs (otherwise k6 drops iterations while allocating them). Use `PRE_VUS=3800` for A/25 s and `PRE_VUS=1000` for A/2 s at 360 RPS.

Wrappers:

- `scripts/run-idle.sh <A|C>`
- `scripts/run-knee.sh <A|C>` (loads idle p99 for the probe threshold; analyzes a 150 s load window)
- `scripts/run-plateau.sh <A|C> <2|25>` (360 RPS by default; 90 s load window, `--skip 5` for A, idle p99 for threshold)

They rebuild/recreate the API, wait for readiness, capture metadata (including `PRE_VUS` / `MAX_VUS`), run k6, analyze, and save outputs.

Analyzer:

```bash
node scripts/analyze-k6.mjs results/raw/<run>.json \
  --phase load --skip 5 --bin 5 \
  --load-seconds 90 --idle-p99 206.5 \
  --summary results/raw/<run>.summary.json
```

It reads k6's raw `http_req_duration` points, filters by `phase`, reports status counts, p99 for 2xx, on-time goodput, and bins. `--skip` now applies to p99 only. `--load-seconds` fixes the load window and enables probe recovery-tail analysis (probe slow threshold = `--probe-threshold` or `1.5 × --idle-p99`; a probe is slow if duration exceeds threshold or it fails with 5xx/timeout; a 429 probe in the first second after load stop is ignored).

**Fixed 2026-12-16:** `dropped_iterations` was being read from the wrong path in the k6 summary export and silently defaulted to 0. It now reads `metrics.dropped_iterations.count` and reports unknown/invalid if missing. Re-checked all M1 summaries: their actual counts were 0, so M1 stands. The first A plateau runs (42 and 2931 drops) were caught by this and rerun after fixing probe/load VU pre-allocation.

Chart: `scripts/chart-goodput.mjs <out.svg> <label=csv> ... [--c0 120] [--trim-last 1]` turns two analyzer CSVs into the M2 goodput-vs-offered SVG.

---

## 3. Results so far

Local machine: **8 vCPU, 7.0 GiB RAM**, k6 co-located with the service. Docker 29.10.1, k6 v2.4.0, Postgres 17. These are **local M1/M2 numbers**, not resume numbers.

| Run | Config | Setup | Result |
|---|---|---|---|
| `idle-C-20261215T084232Z` | C | 120 s, 5 RPS | p99 **205.4 ms**, 599/600 complete, drops 0 |
| `idle-A-20261215T084508Z` | A | 120 s, 5 RPS | p99 **206.5 ms**, 599/600 complete, drops 0 |
| `knee-C-20261215T084724Z` | C | 10→200 RPS over 120 s, 20 s hold, 5 RPS probe | 2xx plateaus **120–121 RPS**; 429s begin around **117 RPS**; admitted p99 **204.1 ms**; 0 drops; 0 5xx |
| `knee-C-20261215T101426Z` | C | 10→200 RPS over 120 s, 20 s hold, 5 RPS probe | 2xx plateaus **120–121 RPS**; 429s begin around **117 RPS**; admitted p99 **204.2 ms**; 0 drops; 0 5xx |
| `knee-A-20261216T170206Z` | A | 10→200 RPS over 120 s, 20 s hold, 5 RPS probe | on-time goodput collapses past the knee; admitted p99 **10.2 s**; recovery tail **10.4 s**; 0 drops |

The “599/600” is the final scheduled iteration being interrupted by the 120 s scenario end, not a dropped iteration.

Idle thresholds for the probe:

- Config A: `1.5 × 206.5 ms ≈ 309.7 ms`
- Config C: `1.5 × 205.4 ms ≈ 308.2 ms`

Committed summaries are under `results/summary/`. Raw k6 output is under `results/raw/` and gitignored.

**C₀ = 120 RPS** for the local stack, with the 5 RPS probe active. Two knee ramps agree on the plateau, the 429 onset, and p99.

### M2 — 3 × C₀ plateau (360 RPS, 90 s, 5 RPS probe)

Four valid runs, all with `dropped_iterations == 0`:

| Run | Config | Deadline | Result |
|---|---|---|---|
| `plateau-A-2s-20261216T165343Z` | A | 2 s | on-time goodput **3.83 req/s**; 31,335 client timeouts (98.9% of completed); 345 2xx; 0 shed |
| `plateau-A-25s-20261216T165730Z` | A | 25 s | 2xx **10,957**, 503 pool timeouts **17,827**; admitted p99 **10,207 ms**; recovery tail **10.5 s** |
| `plateau-C-2s-20261216T163112Z` | C | 2 s | on-time goodput **122.03 req/s**; 21,392 429s (**66.1% shed**); 0 timeouts |
| `plateau-C-25s-20261216T163613Z` | C | 25 s | admitted p99 **205.7 ms**; 21,410 429s (66.1% shed); recovery tail **0.0 s** |

Summary (also in README):

| Config | On-time goodput | Shed | Timeouts | p99 admitted | Recovery tail |
|---|---:|---:|---:|---:|---:|
| **A** | 3.8 req/s | 0% | 98.9% client (2 s); 61.9% 503 pool timeout (25 s) | 10.21 s (pool-timeout-capped) | 10.5 s |
| **C** | 122.0 req/s | 66.1% | 0 | 205.7 ms | 0.0 s |

Chart: `results/summary/goodput-vs-offered.svg` (C and A knee ramps; A collapses past the knee, C plateaus at ~120 RPS). The 3× plateau is past the right edge of the chart.

M2 caveats and operational notes:

- Dedicated VU pre-allocation was required at 360 RPS: `PRE_VUS=3800` for A/25 s, `PRE_VUS=1000` for A/2 s, and probe VUs pre-allocated to 200. Before that, A runs dropped iterations (42 and 2931) and were invalid; those outputs were deleted and rerun.
- k6 `gracefulStop: '0s'` interrupts load iterations still in flight at the 90 s cutoff, so they emit no duration point and are excluded: ~25 for C/2 s, ~720 for A/2 s, ~3,600 for A/25 s. Steady-state A bins show ~122 2xx/s + ~238 503/s at 360 RPS offered. p99 and goodput match the expected steady state.
- The analyzer's `dropped_iterations` bug (always read 0) was fixed; all M1 summaries were re-checked and really are 0.

### M3 — cloud / EKS (closed)

Setup (all cloud summaries carry it in `.meta.txt`): single CloudFormation stack `kleya` in `us-east-1`, EKS **1.32**, **1 × `m7i-flex.large`** worker node (2 vCPU / 8 GiB, 20 GiB gp3), **1 API replica** + in-cluster Postgres 17 (emptyDir), dedicated VPC, classic ELB, and a **separate `m7i-flex.large` load host** running k6 v2.4.0. API image built from `Dockerfile`, pushed to ECR `kleya-api` (digest `sha256:d1280819…`).

| Run | Config | Setup | Result |
|---|---|---|---|
| `cloud-idle-C-20261216T175111Z` | C | EKS stack, 120 s, 5 RPS | p99 **211.4 ms** (threshold 317.1 ms), 599 200s, drops 0 |
| `cloud-idle-A-20261216T175548Z` | A | EKS stack, 120 s, 5 RPS | p99 **206.8 ms** (threshold 310.2 ms), 599 200s, drops 0 |
| `cloud-knee-C-20261216T180008Z` | C | EKS stack, 10→200 RPS over 120 s, 20 s hold, 5 RPS probe | 2xx plateaus **120–121 RPS**; 429s begin around **117 RPS**; admitted p99 **205.0 ms**; 200=13,051, 429=3,623; 0 5xx/timeouts; recovery tail **0.0 s**; drops 0 |
| `cloud-knee-A-20261216T181604Z` | A | EKS stack, 10→200 RPS over 120 s, 20 s hold, 5 RPS probe | on-time goodput collapses past the knee (45.0 req/s over the ramp); admitted p99 **10.20 s** (pool-timeout-capped); recovery tail **10.4 s**; 200=13,079, 503=1,592; drops 0 |

**Cloud `C₀ = 120 RPS`** (same as local — expected from 25 connections × 200 ms service time). **3 × cloud `C₀` = 360 RPS** for the M3 plateaus.

#### M3 plateaus — 3 × C₀ = 360 RPS (90 s, 5 RPS probe)

Four valid runs, all `dropped_iterations == 0`:

| Run | Config | Deadline | Result |
|---|---|---|---|
| `cloud-plateau-A-2s-20261216T182237Z` | A | 2 s | on-time goodput **3.79 req/s**; 31,339 client timeouts (98.9% of completed); 341 2xx; 0 shed |
| `cloud-plateau-A-25s-20261216T182813Z` | A | 25 s | 2xx **10,990**, 503 pool timeouts **17,786** (61.8%); admitted p99 **10,203.5 ms** (10.20 s, pool-timeout-capped); recovery tail **10.5 s** |
| `cloud-plateau-C-2s-20261216T183350Z` | C | 2 s | on-time goodput **122.17 req/s**; 200=10,995, 429=21,380 (66.0% shed); 0 timeouts |
| `cloud-plateau-C-25s-20261216T183926Z` | C | 25 s | 200=10,970, 429=21,405 (66.1% shed); admitted p99 **210.5 ms**; recovery tail **0.0 s** |

Summary (also in README):

| Config | On-time goodput | Shed | Timeouts | p99 admitted | Recovery tail |
|---|---:|---:|---:|---:|---:|
| **A** | 3.8 req/s | 0% | 98.9% client (2 s); 61.8% 503 pool timeout (25 s) | 10.20 s (pool-timeout-capped) | 10.5 s |
| **C** | 122.2 req/s | 66.0% | 0 | 210.5 ms | 0.0 s |

- Chart: `results/summary/goodput-vs-offered-cloud.svg` from the cloud C and A knee ramps (`--c0 120 --trim-last 1`, subtitle names the EKS setup).
- Cloud Grafana check done 2026-12-16 on EKS: all six dashboard panels rendered populated data (requests/s by status, on-time goodput, in-flight, Postgres pool, service p99, event-loop lag); screenshot `/tmp/opencode/grafana-cloud.png` (ephemeral).
- **Cost per 1M successful requests** at 3×C₀ (list price `us-east-1`, service infra only): $0.225/hr ÷ (122.17 req/s × 3600 = 439,800 req/hr) × 1,000,000 = **$0.51**. Inputs: EKS $0.10/hr + 1 × `m7i-flex.large` $0.09576/hr + 20 GiB gp3 $0.00219/hr + classic ELB $0.025/hr + ELB `EstimatedProcessedBytes` (15.24 MB over the 210 s C/2s run → 0.26 GB/hr) $0.00209/hr. Including the separate `m7i-flex.large` load host ($0.09576/hr + 8 GiB gp3 $0.00088/hr) = **$0.73 per 1M**. List prices; account credits not applied; public IPv4 charges excluded.
- README + PLAN updated with results, cost, and filled resume bullets; stack torn down and verified clean.

Important: in the knee k6 summary, `http_req_failed` includes 429s. That is not an error rate for this experiment. Use the analyzer's status breakdown.

---

## 4. M1 — closed

M1 definition: service, warm pool, counter, metrics, k6 script, idle baselines; **C₀ recorded, repeatable, `dropped_iterations == 0`**.

Done 2026-12-15. Two C knee ramps agree (see §3), both with 0 drops and 0 5xx. `C₀ = 120 RPS` is recorded in `PLAN.md` and the README. Local M1 numbers only — the final value is re-measured on EKS in M3.

---

## 5. M2 and M3 — closed (M3 cloud / EKS)

M2 done 2026-12-16: four valid plateaus at 3 × C₀ = 360 RPS (A/C × 2 s/25 s), results table in the README, chart at `results/summary/goodput-vs-offered.svg` from the C and A knee ramps. Analyzer now does recovery tails, the slow-probe threshold, the post-stop 429 ignore, and the fixed 90 s window. Local numbers only — do not put them on the resume.

### 5.1 M3 — built, measured, torn down (all committed and pushed)

- **CloudFormation stack + manifests + scripts** (commits `aac456f` … `08014b0`, `3f5b349`):
  - `infra/kleya-eks.yaml` — stack `kleya` in `us-east-1`. Dedicated VPC `10.42.0.0/16`, 2 public subnets (cluster + `kubernetes.io/role/elb=1` tags), EKS **1.32** cluster `kleya`, `AccessConfig`: `AuthenticationMode: API_AND_CONFIG_MAP`, `BootstrapClusterCreatorAdminPermissions: false`, explicit `AWS::EKS::AccessEntry` for caller ARN with `AmazonEKSClusterAdminPolicy`; addons `vpc-cni` / `kube-proxy` / `coredns` (all `DependsOn: Cluster`); 1 managed node group `m7i-flex.large` (min/desired/max 1, `DiskSize: 20`, AL2023); ECR repo `kleya-api` (`EmptyOnDelete: true`); separate load EC2 `m7i-flex.large` (`Name: kleya-load`, SSH SG open to caller IP only, user-data installs rsync/gzip/tar); AMI via SSM `/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64`.
  - `infra/k8s/kleya.yaml` — namespace `kleya`, Postgres `postgres:17-alpine` (emptyDir), API Deployment (1 replica, image placeholder replaced by `cloud-up.sh`), `Service api` type `LoadBalancer` (in-tree classic ELB — **not** in CloudFormation).
  - `infra/k8s/observability.yaml` — Prometheus + Grafana; configmaps `grafana-datasources`, `grafana-dashboard-provider`, `grafana-dashboards` are created by `cloud-up.sh` from `infra/grafana/*`.
  - `scripts/lib-cloud.sh`, `scripts/cloud-up.sh`, `scripts/cloud-down.sh`, `scripts/run-cloud.sh`.
- **AWS account gotcha:** account `161012475209` is on the **AWS Free plan** (~$184 credits; expires 2027-01-27). Only **Free-Tier-eligible** instance types can be launched — use **`m7i-flex.large`** (2 vCPU / 8 GiB, $0.09576/hr in `us-east-1`). `m7i.large` / `c7i.xlarge` fail with `InvalidRequest: not eligible for Free Tier`. The first stack creation also failed because the EKS addons raced the cluster (fixed with `DependsOn: Cluster`). A rolled-back stack cannot be reused — `delete-stack`, then `cloud-up.sh` again.
- **SSH key:** key pair `kleya-load` was created/imported **outside** CloudFormation; private key at `~/.ssh/kleya-load`. Both the key pair and local key files were deleted by teardown.
- **Cloud resources (torn down):** stack `kleya` was `CREATE_COMPLETE` from 2026-12-16 17:31 UTC until teardown. It had cluster `kleya`, one `m7i-flex.large` node, a separate `m7i-flex.large` load host, ECR repo `kleya-api` (`EmptyOnDelete: true`), kubeconfig `results/raw/kubeconfig-cloud`, and ELB hostname in `results/raw/cloud-state.txt`. `scripts/cloud-down.sh` removed `svc/api`, the classic ELB, the stack (along with ECR), the key pair, local key files, kubeconfig, and cloud-state. **Teardown verified clean 2026-12-17:** no `CREATE_COMPLETE`/`UPDATE_COMPLETE` stacks, no EKS clusters, no running EC2 instances, no ELBs, no `kleya-api` ECR repo, key pair not found, local files absent. **Account-wide audit 2026-12-17:** no running EC2 instances, EBS volumes, Elastic IPs, NAT gateways, ELBs/ALBs/NLBs, EKS clusters, RDS, or ECS services in any opted-in region. The leftover storage-only items from other projects were then deleted: 4 EBS snapshots and their 4 AMIs (2 in `us-east-1`, 2 in `us-west-1`), ECR repos `cassian-api` / `cassian-worker`, S3 buckets `bix-tfstate-161012475209`, `cassian-checkpoints-161012475209-us-east-1`, `cassian-terraform-161012475209-us-east-1`, DynamoDB table `cassian-jobs`, and Route53 hosted zones `synapes-dev.online` / `bix.synapes-dev.online`. Final sweep found zero resources in any opted-in region. Helper `source scripts/lib-cloud.sh` still gives `stack_output`, `load_ip`, `api_hostname`, etc. for any future cloud-up.
- **Cloud runs done (valid, 0 drops):** cloud idle C & A, cloud knee C, cloud knee A, and all four 360 RPS plateaus (see §3); committed and pushed.
- **`scripts/run-cloud.sh <idle|knee|plateau> <A|C> [2|25]`** switches the API config (`kubectl -n kleya set env deployment/api CONFIG=<X>` + rollout restart), runs k6 on the load host (`--quiet --out json=… --summary-export …`), gzips and streams raw output back, analyzes locally with `analyze-k6.mjs`, saves `results/summary/cloud-*.{json,csv,txt,meta.txt}` and `.api.log` (logs gitignored), and removes raw files on the load host.
  - `scripts/run-cloud.sh idle <A|C>` — 120 s at 5 RPS.
  - `scripts/run-cloud.sh knee <A|C>` — 150 s load (ramp 10→200 RPS / 120 s + 20 s hold) + probe; default `PRE_VUS=3000` for A.
  - `RATE=360 scripts/run-cloud.sh plateau <A|C> <2|25>` — `RATE` is required; 90 s load. A auto-picks `PRE_VUS = rate×2 + 300` (1020 at 360) for 2 s and `rate×10 + 300` (3900 at 360) for 25 s, and auto-sets `--skip 5` (p99 only). Override with `PRE_VUS` / `MAX_VUS` if needed. **Any run with `dropped_iterations > 0` is invalid (analyzer exits 2) — raise `PRE_VUS` and rerun; never fudge the rate.**

### 5.2 M3 checklist — complete

1. **Cloud Config A knee ramp** — done, `cloud-knee-A-20261216T181604Z` (commit `8a5b0d5`).
2. **Four cloud plateaus at 360 RPS** — all valid (`dropped_iterations == 0`), results in §3; commits `517bc0c`, `84c78d4`, `214b3cc`.
3. **Cloud chart** — `results/summary/goodput-vs-offered-cloud.svg` (commit `4cee855`); local chart kept as `results/summary/goodput-vs-offered.svg`.
4. **Cloud Grafana check** — done 2026-12-16 on EKS via port-forward + headless Chrome; all six panels populated. Screenshot `/tmp/opencode/grafana-cloud.png` is ephemeral.
5. **Cost per 1M successful requests** — done: **$0.51 service infra** ($0.73 including the separate load host). Inputs and formula recorded in README + PLAN.
   - Verified `us-east-1` Price List API values (queried 2026-12-16): EKS cluster **$0.10/hr**; EC2 **m7i-flex.large on-demand Linux $0.09576/hr**; EBS **gp3 $0.08/GB-month**; **classic ELB $0.025/hr + $0.008/GB processed**.
   - Classic ELB data metric is **`EstimatedProcessedBytes`** under `AWS/ELB` (not `ProcessedBytes`). Measured 15.24 MB over the C/2s run window (210 s) → 0.26 GB/hr → $0.00209/hr.
   - `aws pricing get-products` requires the JSON filters form: `--filters '[{"Type":"TERM_MATCH","Field":"instanceType","Value":"m7i-flex.large"},…]'` (the `Name=/Values=` CSV form is rejected). Parse with `jq -r '.PriceList[] | fromjson | …'`.
   - Formula: hourly service cost ÷ (122.17 req/s × 3600 = 439,800 req/hr) × 1,000,000 = **$0.51**. List prices reported; Free-plan credits not applied; public IPv4 charges excluded.
6. **Write-up** — done in `README.md` + `docs/PLAN.md` (commit `9fefb68`); HANDOFF updated in the final commit.
7. **Commit and push** — done after results, chart, cost, and write-up.
8. **Teardown** — done with `scripts/cloud-down.sh`; verified nothing remains (see §5.1). If re-running teardown in future: the classic ELB lives outside CloudFormation, so a VPC-dependency delete failure is almost always the ELB — delete it and retry.

---

## 6. Locked scope — do not re-add

Deliberately cut: explicit app queue, priority reserve, Configs B/B2/D, SQS/DLQ brownout, EventBridge, retry-client experiment, Kind, nested stacks, change sets, drift demo. Do not add these back without the user asking.

Other rules:

- 429 is shed, not an error. Never use 503 for deliberate rejection.
- p99 counts admitted 2xx only; the resume bullet must say “for admitted requests.”
- A's p99 is **pool-timeout-capped** at 10 s, and timed-out requests become 5xx and are excluded from p99.
- No number goes on the resume until measured on the final setup.

---

## 7. Current environment / temp files

- Raw k6 data: `~/Projects/kleya/results/raw/` — gitignored.
- Committed summaries: `~/Projects/kleya/results/summary/` (local M1/M2 `*.csv/json/txt/meta.txt`; cloud M3 `cloud-*.csv/json/txt/meta.txt`).
- Per-run API logs: `results/summary/*.api.log` — gitignored by `*.log`.
- Cloud state: **removed by teardown** — `results/raw/cloud-state.txt`, `results/raw/kubeconfig-cloud`, `~/.ssh/kleya-load(.pub)`, remote load host, and `kleya` stack are all gone. `/tmp/opencode/cloud-*.log` are harness-managed shell logs (ephemeral).
- Smoke leftovers: `/tmp/kleya-*` — disposable.
- OpenCode shell logs and `/tmp/opencode/` test renders — managed by the harness.
- Docker volumes: `kleya_pgdata`, `kleya_promdata`, `kleya_grafanadata`.

Local Docker stack is up (API Config A); the EKS stack `kleya` is torn down. To switch local configs:

```bash
CONFIG=A docker compose up -d --no-deps --force-recreate api
CONFIG=C docker compose up -d --no-deps --force-recreate api
```

---

## 8. Other outstanding resume tasks

Unrelated to Kleya, but do not lose them:

- Add the merged **CNCF Go contribution** to the resume. User still needs to provide the project name.
- Verify odd dates: Repowise “Oct 2026 – Present”, Powertools “Nov 2026 – Present”, Bix “Nov – Dec 2026”, Cassian “Sep – Dec 2026”, Synapse “Apr – May 2026”.
- Book **SAA-C03** 5–6 weeks out.

---

## 9. Working style

Casual, decisive, short. Push back on over-engineering. Milestones, not weeks. CloudFormation, not Terraform. No Kind. Commit and push after each logical chunk. Explain trade-offs; don't hand over menus.

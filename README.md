# Kleya

**Overload protection for a service whose bottleneck is Postgres.**

Kleya is a small Node.js/TypeScript API backed by Postgres. Under load it does
one thing: it admits only the work it can finish on time and rejects the rest
with `429 + Retry-After`. Everything here measures what that buys — and what
it costs.

> **Status:** M1, M2, and M3 complete. On EKS (**1 × `m7i-flex.large` node,
> 1 API replica, separate `m7i-flex.large` load host**), `C₀ = 120 RPS`. At
> 3 × `C₀` (360 RPS offered) admission control holds p99 at **211 ms** for
> admitted requests and on-time goodput at **122 RPS**, shedding **66%** with
> 429s, where no protection collapses to **3.8 RPS** goodput, a **10.2 s**
> p99 (pool-timeout-capped), and a **10.5 s** recovery tail. Service
> infrastructure costs **$0.51 per 1M successful requests** at list price
> (**$0.73** including the load host).

## The problem

Past its knee, a service does not just slow down — it stops finishing work.
Requests arrive faster than Postgres connections can serve them, so they line
up. Latency grows with queue depth, clients time out and retry, and the queue
grows faster. When the traffic stops, the service stays broken while it drains.

The usual fix is more workers. The right fix is to refuse work you cannot
finish, immediately, so clients can retry somewhere else or back off.

## How it works

```
k6 (open loop, separate machine)
        │
        ▼
   Express API
     ├─ in-flight counter (25)      ← Config C only
     ├─ Postgres pool (25, warmed)
     └─ SELECT pg_sleep(0.2)        ← connection held for the whole request
        │
        ▼
   Prometheus ──▶ Grafana
```

Two configs, one endpoint, same load:

| Config | Behavior |
|---|---|
| **A** — no protection | No counter. Requests wait in the pool's line. `connectionTimeoutMillis: 10000` caps the wait; a timeout returns a 5xx. |
| **C** — admission control | `in_flight ≤ 25`, otherwise `429 + Retry-After`. The pool timeout is a 2 ms backstop. |

The handler holds its connection for the whole request, so service time is a
known `L = 200 ms` and capacity is arithmetic: `C = 25 / 0.2 = 125 RPS`.
`C₀` — the real knee — is measured, not assumed.

## Measurement

Load is generated with **k6 in open-loop mode**. A closed-loop generator backs
off as latency rises, which hides the exact collapse being measured.

Each config runs twice, same script, different `DEADLINE`:

- **2 s deadline** — what a real client experiences. Measures on-time goodput
  (2xx within 2 s), shed rate, client timeouts.
- **25 s timeout** — measures p99 for admitted requests.

A 5 RPS **probe** runs through the same path and 120 s past the end of the load.
It instruments the recovery tail: `t(last slow probe) − t(load stop)`, where
"slow" is `1.5 × p99_idle` from an idle baseline.

A run is valid only if `dropped_iterations == 0`. If k6 cannot keep up with the
offered rate, the offered rate is a lie.

## Results — final (EKS)

Measured 2026-12-16 (UTC) on CloudFormation stack `kleya` in `us-east-1`:

- EKS 1.32, **1 × `m7i-flex.large`** worker node (2 vCPU / 8 GiB, 20 GiB gp3)
- **1 API replica** + in-cluster Postgres 17 (emptyDir), Prometheus, Grafana
- classic ELB in front of the API
- **separate `m7i-flex.large` load host** running k6 v2.4.0
- k6 open loop; the 5 RPS probe is excluded from offered load

Cloud idle baselines (120 s at 5 RPS, 0 drops): Config C p99 **211.4 ms**
(probe threshold 317.1 ms), Config A p99 **206.8 ms** (threshold 310.2 ms).

Cloud knee ramps (10→200 RPS over 120 s + 20 s hold, 5 RPS probe, 0 drops):

| Run | Config | Result |
|---|---|---|
| `cloud-knee-C-20261216T180008Z` | C | 2xx plateaus **120–121 RPS**; 429s begin around **117 RPS**; admitted p99 **205.0 ms**; 13,051 200s / 3,623 429s; 0 5xx/timeouts; recovery tail **0.0 s** |
| `cloud-knee-A-20261216T181604Z` | A | on-time goodput collapses past the knee; admitted p99 **10.20 s** (pool-timeout-capped); recovery tail **10.4 s**; 13,079 200s / 1,592 503s |

**Cloud `C₀ = 120 RPS`**, so the M3 plateaus run at **3 × `C₀` = 360 RPS**.

### M3 — A vs C at 3 × C₀ (360 RPS), EKS

90 s plateau at 360 RPS offered, 5 RPS probe, four runs per the plan (A and C ×
2 s and 25 s deadline). All four runs are valid (`dropped_iterations == 0`).
Goodput, shed, and client timeouts come from the 2 s-deadline run; admitted p99
and recovery tail come from the 25 s-deadline run.

| Config | On-time goodput | Shed | Timeouts | p99 admitted | Recovery tail |
|---|---:|---:|---:|---:|---:|
| **A** — no protection | 3.8 req/s | 0% | 98.9% client timeouts (2 s); 61.8% 503 pool timeouts (25 s) | 10.20 s (pool-timeout-capped) | 10.5 s |
| **C** — admission control | 122.2 req/s | 66.0% | 0 | 210.5 ms | 0.0 s |

Runs: `cloud-plateau-A-2s-20261216T182237Z`,
`cloud-plateau-A-25s-20261216T182813Z`,
`cloud-plateau-C-2s-20261216T183350Z`,
`cloud-plateau-C-25s-20261216T183926Z`. Full summaries are under
`results/summary/cloud-*`.

`p99` counts admitted 2xx load requests only, excluding the probe; A's p99
skips the first 5 s while the queue fills. On-time goodput is 2xx finished
within 2 s. In the 2 s-deadline A run, 341 2xx requests completed on time and
31,339 requests timed out (98.9% of completed load requests). In the 25 s A run,
10,990 2xx completed and 17,786 returned 503 pool timeouts. C's admitted 2xx
rate is ~122 RPS, matching `C₀`. The in-cluster Prometheus/Grafana dashboard was
verified on EKS with all six panels populated.

![On-time goodput vs offered load — EKS](results/summary/goodput-vs-offered-cloud.svg)

Cloud knee ramps (C and A) showing on-time goodput against offered load. Config
A tracks offered load until the knee, then falls to zero; C flattens at
~120 RPS. The 3 × `C₀` plateau is past the right edge of this chart; see the
table above for that operating point.

### Cost per 1M successful requests (at 3 × C₀)

`us-east-1` on-demand list prices verified with the AWS Price List API on
2026-12-16. **Service infrastructure only** (load host listed separately):

| Item | Unit price | Hourly |
|---|---:|---:|
| EKS control plane | $0.10/hr | $0.10000 |
| 1 × `m7i-flex.large` worker node | $0.09576/hr | $0.09576 |
| Node EBS, 20 GiB gp3 | $0.08/GB-month | $0.00219 |
| Classic ELB | $0.025/hr | $0.02500 |
| ELB data processed (measured) | $0.008/GB | $0.00209 |
| **Total** | | **$0.225/hr** |

- At 3 × `C₀`, Config C on-time goodput is **122.17 req/s** = 10,995 requests
  in 90 s = **439,800 successful requests/hour**.
- `$0.225/hr ÷ 439,800 req/hr × 1,000,000` = **$0.51 per 1M successful
  (on-time 2xx) requests**.
- **Including the separate load host** — `m7i-flex.large` $0.09576/hr + 8 GiB
  gp3 root volume $0.00088/hr = $0.09664/hr — total is $0.322/hr, or **$0.73
  per 1M successful requests**.
- ELB data processed is AWS CloudWatch `EstimatedProcessedBytes` for the C 2 s
  plateau run window: 15.24 MB over 210 s → 0.26 GB/hr → $0.00209/hr.
- Other workloads (Postgres, Prometheus, Grafana) share the single worker node
  and add no EC2 cost. EKS control plane is 44% of the service hourly cost.
- Reported at list price; the AWS account is on a Free plan with credits, so
  actual billed cost was lower. Public IPv4 address charges are excluded.

## Results — local stack (development runs, not resume numbers)

Local machine: 8 vCPU, 7.0 GiB RAM, k6 co-located with the service.

| Run | Config | Load | Result |
|---|---|---|---|
| `idle-C-20261215T084232Z` | C | 5 RPS, 120 s | p99 205.4 ms |
| `idle-A-20261215T084508Z` | A | 5 RPS, 120 s | p99 206.5 ms |
| `knee-C-20261215T084724Z` | C | 10→200 RPS over 120 s, 20 s hold | 2xx plateau 120–121 RPS, 429s from ~117 RPS, p99 204.1 ms, 0 drops, 0 5xx |
| `knee-C-20261215T101426Z` | C | 10→200 RPS over 120 s, 20 s hold | 2xx plateau 120–121 RPS, 429s from ~117 RPS, p99 204.2 ms, 0 drops, 0 5xx |
| `knee-A-20261216T170206Z` | A | 10→200 RPS over 120 s, 20 s hold | on-time goodput collapses past the knee, p99 10.2 s, recovery tail 10.4 s, 0 drops |

The two C knee ramps agree, so `C₀ = 120 RPS` for this stack.

### Local M2 — A vs C at 3 × C₀

90 s plateau at 360 RPS offered (3 × 120), 5 RPS probe, four valid runs
(`dropped_iterations == 0`):

| Config | On-time goodput | Shed | Timeouts | p99 admitted | Recovery tail |
|---|---:|---:|---:|---:|---:|
| **A** — no protection | 3.8 req/s | 0% | 98.9% client timeouts (2 s); 61.9% 503 pool timeouts (25 s) | 10.21 s (pool-timeout-capped) | 10.5 s |
| **C** — admission control | 122.0 req/s | 66.1% | 0 | 205.7 ms | 0.0 s |

![On-time goodput vs offered load — local](results/summary/goodput-vs-offered.svg)

Local knee ramps (C and A). Raw k6 JSON is under `results/raw/` and is
gitignored; committed summaries are under `results/summary/`.

## Run locally

```bash
docker compose up -d --build
curl http://localhost:3000/work
open http://localhost:3001   # Grafana, anonymous admin
```

`http://localhost:3000` is the API, Prometheus is on `:9090`, and Postgres is
published on `:5433`. The API has `/work`, `/healthz`, `/readyz`, and `/metrics`.

Switch configs by recreating only the API container:

```bash
CONFIG=A docker compose up -d --no-deps --force-recreate api
CONFIG=C docker compose up -d --no-deps --force-recreate api
```

The load scripts default to `http://localhost:3000`. For a real run, put k6 on a
separate machine and set `BASE_URL`:

```bash
k6 run -e BASE_URL=http://<api-host>:3000 -e CONFIG=C -e DEADLINE=25s load/idle.js
k6 run -e BASE_URL=http://<api-host>:3000 -e CONFIG=C -e DEADLINE=2s -e RATE=360 load/plateau.js
```

For local runs, the wrappers capture metadata, raw output, a summary, and an
API log:

```bash
scripts/run-idle.sh C
scripts/run-knee.sh C
scripts/run-plateau.sh C 2     # deadline 2 s, 90 s at 3 × C₀
scripts/run-plateau.sh A 25    # deadline 25 s
```

For the cloud runs (the final measurements), the wrappers were:

```bash
scripts/cloud-up.sh
scripts/run-cloud.sh knee C
RATE=360 scripts/run-cloud.sh plateau C 2
scripts/cloud-down.sh
```

The EKS stack was torn down after the measurements and the AWS account was
swept clean of billable resources; only the committed summaries are kept.

## Stack

Node.js · TypeScript · Express · PostgreSQL · `pg` · `prom-client` · k6 ·
Prometheus · Grafana · Docker Compose · CloudFormation · Amazon EKS

## Docs

- [`docs/PLAN.md`](docs/PLAN.md) — scope, experiment design, milestones, and
  the resume bullets this project has to earn.
- [`docs/HANDOFF.md`](docs/HANDOFF.md) — session state and remaining tasks.

## License

MIT

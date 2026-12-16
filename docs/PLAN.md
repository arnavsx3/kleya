# Kleya — scope and resume bullets

> Living document. It changes as milestones land. Any number in brackets is a
> placeholder until a committed run produces it.

## 1. Goal

Replace Synapse on the resume as the third project.

- **Primary:** Resume A — cloud / DevOps / SRE.
- **Secondary:** Resume B reuses bullets 1 and 2.
- **Genre:** overload and degradation. Cassian measures interruption and cost;
  Bix measures regional failure and recovery. Kleya measures what a service
  does when offered load exceeds what it can serve.

## 2. The project

A small service that **rejects work instead of collapsing**. Past its capacity,
a service without protection queues everything, so latency explodes and it
stays broken after the traffic stops. Kleya caps in-flight requests at what
Postgres can serve and answers the rest immediately with `429 + Retry-After`.

## 3. Stack

- Node.js + TypeScript + Express
- PostgreSQL with `pg`, pool size 25
- `prom-client`, Prometheus, Grafana
- k6 on a **separate machine**
- Docker Compose for local work, then **one CloudFormation template** to EKS
  for the final measured run only (tear it down after)

## 4. Architecture

`k6 (open loop)` → `Express API` (in-flight counter) → `Postgres` (pool 25),
with Prometheus and Grafana on the side.

- The handler runs `SELECT pg_sleep(0.2)` and **holds the connection for the
  whole request**, so `L = 200 ms` exactly.
- The server does **not** cancel queued work when a client disconnects (the
  Express default). Without that, A's queue never fills.

## 5. Configs

| Config | Behavior |
|---|---|
| **A** — no protection | No counter. Requests wait in the pool's line. `connectionTimeoutMillis: 10000`, and a timeout returns a 5xx. |
| **C** — admission control | Counter `in_flight ≤ 25`, otherwise `429 + Retry-After`. `connectionTimeoutMillis: 2` is a backstop only. Release the counter in a `finally` block. |

**Pool setup (both):** open all 25 connections at boot, set
`idleTimeoutMillis: 0` and `keepAlive: true`. Otherwise idle connections close
and C sends false 429s on cold ones.

**Release order (C):** release the DB connection *before* decrementing the
counter. The invariant is `counter ≥ connections in use`; decrementing first
lets a new request take a slot and hit a not-yet-returned connection, causing a
false 429 from the 2 ms backstop.

## 6. Definitions

| Term | Definition |
|---|---|
| offered | requests/sec from k6's load scenario. Excludes the probe. |
| admitted | 2xx + 5xx |
| **on-time goodput** | 2xx finished within **2 s**, per second |
| shed | 429 ÷ offered |
| p99 | k6 `http_req_duration{expected_response:true}` (2xx only). In A, skip the first 5 s of the plateau while the queue fills. |
| **C₀** | measured capacity: the rate where 2xx/s on **C** stops rising and 429s begin. **Measured: 120 RPS** on the local stack (two knee ramps agree) and **120 RPS on EKS** (one cloud knee ramp). |
| recovery tail | `t(last slow probe) − t(load stop)`. A probe is slow if it takes longer than the threshold, or fails (5xx or timeout). |
| threshold | `1.5 × p99_idle` |

`p99_idle` comes from a **120 s baseline** at 5 RPS on an unloaded service,
measured per config.

## 7. Measurement

- **Open-loop load only.** `ramping-arrival-rate` to find `C₀`;
  `constant-arrival-rate` for a **90 s plateau at 3 × C₀**.
- **Two runs per config**, same script, set by a `DEADLINE` env var:
  - 2 s timeout → on-time goodput
  - 25 s timeout → p99
- **Probe:** 5 RPS, low priority, 25 s timeout in both runs, runs until
  load stop + 120 s, excluded from offered load. Ignore a 429 in the first
  second after the stop.
- **Validity check:** `dropped_iterations == 0`. If it isn't, use 2× instead
  of 3× or a bigger load machine.

## 8. Results

### Final — EKS (`us-east-1`) — resume numbers

Setup: CloudFormation stack `kleya`, EKS 1.32, **1 × `m7i-flex.large`** worker
node (2 vCPU / 8 GiB, 20 GiB gp3), **1 API replica** + in-cluster Postgres 17,
Prometheus, Grafana; classic ELB; **separate `m7i-flex.large` load host**
(k6 v2.4.0). All four plateau runs valid (`dropped_iterations == 0`); cloud
`C₀ = 120 RPS` from the C knee ramp (2xx plateau 120–121 RPS, 429 onset
~117 RPS, admitted p99 205.0 ms, recovery tail 0.0 s).

Cloud idle p99: C 211.4 ms, A 206.8 ms (probe thresholds 317.1 / 310.2 ms).
Cloud A knee: admitted p99 10.20 s (pool-timeout-capped), recovery tail 10.4 s.

90 s plateau at 3 × C₀ = 360 RPS offered, 5 RPS probe:

| | on-time goodput | shed | p99 (admitted) | recovery tail |
|---|---|---|---|---|
| **A** at 3×C₀ | 3.8 req/s | 0% | 10.20 s (pool-timeout-capped) | 10.5 s |
| **C** at 3×C₀ | 122.2 req/s | 66.0% | 210.5 ms | 0.0 s |

Timeouts: A has 98.9% client timeouts at the 2 s deadline and 61.8% 503 pool
timeouts at the 25 s deadline; C has zero. Chart:
`results/summary/goodput-vs-offered-cloud.svg` (cloud C and A knee ramps).

**Cost per 1M successful requests at 3×C₀ (list price, service infra only):**
$0.225/hr ÷ (122.17 req/s × 3600) × 1,000,000 = **$0.51 per 1M on-time 2xx
requests**. Inputs: EKS $0.10/hr + 1 × `m7i-flex.large` $0.09576/hr + 20 GiB
gp3 $0.00219/hr + classic ELB $0.025/hr + ELB `EstimatedProcessedBytes`
(15.24 MB over 210 s → 0.26 GB/hr) $0.00209/hr. Including the separate
`m7i-flex.large` load host (+$0.09576/hr + 8 GiB gp3 $0.00088/hr):
**$0.73 per 1M**. List prices; account credits not applied; public IPv4
charges excluded.

### Local stack (8 vCPU — not resume numbers)

Measured 2026-12-16. 90 s plateau at 3 × C₀ = 360 RPS offered, 5 RPS probe,
all four runs valid (`dropped_iterations == 0`).

| | on-time goodput | shed | p99 (admitted) | recovery tail |
|---|---|---|---|---|
| **A** at 3×C₀ | 3.8 req/s | 0% | 10.21 s (pool-timeout-capped) | 10.5 s |
| **C** at 3×C₀ | 122.0 req/s | 66.1% | 205.7 ms | 0.0 s |

Timeouts: A has 98.9% client timeouts at the 2 s deadline (25 s-deadline run:
61.9% 503 pool timeouts); C has zero. Chart:
`results/summary/goodput-vs-offered.svg` (C and A knee ramps). Full table and
runs in the README.

## 9. Milestones

**M1 — Service and knee.** Express, Postgres, the handler, pool warmup,
counter, and metrics (`http_requests_total{status}`, duration histogram,
`in_flight`, pool gauges, `on_time_goodput`, event-loop lag). Write the k6
script (ramp, plateau, probe, `DEADLINE`). Capture the idle baselines.
*Done when:* `C₀` is recorded, repeatable, and `dropped_iterations` is 0.
**Done (2026-12-15):** two C knee ramps agree — 2xx plateau 120–121 RPS,
429 onset ~117 RPS, admitted p99 ~204 ms, 0 drops, 0 5xx. `C₀ = 120 RPS`
for the local 8 vCPU stack; final EKS value comes in M3.

**M2 — Compare.** Run A and C at 3 × C₀, both runs each.
*Done when:* one table (p99, on-time goodput, shed, timeouts, recovery tail)
and one chart (on-time goodput vs offered load, two lines).
**Done (2026-12-16):** four valid plateau runs at 360 RPS (A/C × 2 s/25 s,
`dropped_iterations == 0`); table in the README; chart
`results/summary/goodput-vs-offered.svg` from the C and A knee ramps. Local
numbers only.

**M3 — Cloud.** One CloudFormation template, final EKS run, cost per 1M
successful requests, write-up. With R replicas, limits stay per pod and C₀ is
per pod, so recompute 3×.
*Done when:* every bullet is filled from EKS numbers.
**Done (2026-12-17; runs 2026-12-16 UTC):** stack `kleya` in `us-east-1`
(1 × `m7i-flex.large` node, 1 API replica, separate `m7i-flex.large` load
host); cloud `C₀ = 120 RPS`; four valid 360 RPS plateaus (C: p99 210.5 ms,
goodput 122.2 req/s, 66.0% shed, recovery tail 0.0 s; A: goodput 3.8 req/s,
p99 10.20 s pool-timeout-capped, recovery tail 10.5 s); cloud chart
`results/summary/goodput-vs-offered-cloud.svg`; Grafana checked on EKS; cost
**$0.51 per 1M successful requests** ($0.73 including load host); stack torn
down. Write-up in README.

## 10. Resume bullets (EKS, final)

**Resume A**

1. Held p99 at **211 ms** for admitted requests at 3× measured capacity
   (vs **10.2 s** without admission control, pool-timeout-capped) on
   **1 × `m7i-flex.large`** (EKS, 1 API replica; separate load host), shedding
   **66%** with `429 + Retry-After`.
2. Raised on-time goodput (2xx within 2 s) from **3.8** to **122** RPS at 3×
   capacity on the same **1 × `m7i-flex.large`** EKS setup (1 API replica).
3. Removed a **10.5 s** recovery tail after load stopped (to **0 s**).

**Resume B:** reuse bullets 1 and 2.

Note on A's p99: it is pinned by `connectionTimeoutMillis: 10000`, and
timed-out requests become 5xx, so they're excluded from
`expected_response:true`. Always label it pool-timeout-capped.

## 11. ADRs

1. **In-flight limit over rate limit** — it adapts when latency changes.
2. **`429 + Retry-After` over 503** — it tells clients to back off.
3. **Open-loop load and the two-deadline measurement** — closed-loop load hides
   the collapse.

## 12. Rules

1. Open-loop load only.
2. `dropped_iterations == 0`, or the run is invalid.
3. 429 is shed, not an error. Never use 503 for deliberate rejection.
4. p99 counts admitted 2xx only, and the bullet says "for admitted requests."
5. Derive first, measure second.
6. Every number names its setup (instance type, count, replicas).
7. No number goes on the resume until it is measured.

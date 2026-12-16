# Kleya

**Overload protection for a service whose bottleneck is Postgres.**

Kleya is a small Node.js/TypeScript API backed by Postgres. Under load it does
one thing: it admits only the work it can finish on time and rejects the rest
with `429 + Retry-After`. Everything here measures what that buys — and what
it costs.

> **Status:** M1 and M2 complete on the local stack. `C₀ = 120 RPS`; at 3 × `C₀`
> admission control holds p99 at ~206 ms and goodput at ~122 RPS while shedding
> 66% with 429s, where no protection collapses to a 10.2 s p99 and a 10.5 s
> recovery tail. **M3 — the EKS run — is next.** Local numbers are not resume
> numbers; those come from the final cloud run.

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

## Results so far

Local stack: 8 vCPU, 7.0 GiB RAM, k6 co-located with the API. These runs are
local measurements, not resume numbers.

| Run | Config | Load | Result |
|---|---|---|---|
| `idle-C-20261215T084232Z` | C | 5 RPS, 120 s | p99 205.4 ms |
| `idle-A-20261215T084508Z` | A | 5 RPS, 120 s | p99 206.5 ms |
| `knee-C-20261215T084724Z` | C | 10→200 RPS over 120 s, 20 s hold | 2xx plateau 120–121 RPS, 429s from ~117 RPS, p99 204.1 ms, 0 drops, 0 5xx |
| `knee-C-20261215T101426Z` | C | 10→200 RPS over 120 s, 20 s hold | 2xx plateau 120–121 RPS, 429s from ~117 RPS, p99 204.2 ms, 0 drops, 0 5xx |
| `knee-A-20261216T170206Z` | A | 10→200 RPS over 120 s, 20 s hold | on-time goodput collapses past the knee, p99 10.2 s, recovery tail 10.4 s, 0 drops |

The two C knee ramps agree, so `C₀ = 120 RPS` for this stack. Full summaries are
under `results/summary/`.

### M2 — A vs C at 3 × C₀

90 s plateau at 360 RPS offered (3 × 120), 5 RPS probe, four runs per the plan
(A and C × 2 s and 25 s deadline). All four runs are valid
(`dropped_iterations == 0`). Goodput, shed, and client timeouts come from the
2 s-deadline run; admitted p99 and recovery tail come from the 25 s-deadline
run.

| Config | On-time goodput | Shed | Timeouts | p99 admitted | Recovery tail |
|---|---:|---:|---:|---:|---:|
| **A** — no protection | 3.8 req/s | 0% | 98.9% client timeouts (2 s); 61.9% 503 pool timeouts (25 s) | 10.21 s (pool-timeout-capped) | 10.5 s |
| **C** — admission control | 122.0 req/s | 66.1% | 0 | 205.7 ms | 0.0 s |

`p99` counts admitted 2xx load requests only, excluding the probe; A's p99
skips the first 5 s while the queue fills. On-time goodput is 2xx finished
within 2 s. C's admitted 2xx rate is ~122 RPS, matching `C₀`.

![On-time goodput vs offered load](results/summary/goodput-vs-offered.svg)

Knee ramps (C and A) showing on-time goodput against offered load. Config A
tracks offered load until the knee, then falls to zero; C flattens at ~120 RPS.
The M2 plateau is at 360 RPS, past the right edge of this chart; see the table
for that operating point.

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

Raw k6 JSON is under `results/raw/` and is gitignored. The small summary, CSV,
and text outputs under `results/summary/` are kept.

## Stack

Node.js · TypeScript · Express · PostgreSQL · `pg` · `prom-client` · k6 ·
Prometheus · Grafana · Docker Compose · CloudFormation · Amazon EKS

## Docs

- [`docs/PLAN.md`](docs/PLAN.md) — scope, experiment design, milestones, and
  the resume bullets this project has to earn.

## License

MIT

# Kleya

**Overload protection for a service whose bottleneck is Postgres.**

Kleya is a small Node.js/TypeScript API backed by Postgres. Under load it does
one thing: it admits only the work it can finish on time and rejects the rest
with `429 + Retry-After`. Everything here measures what that buys — and what
it costs.

> **Status:** scaffolded. M1 in progress. No measured numbers yet; every
> result below is a target until the runs are committed.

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

## Stack

Node.js · TypeScript · Express · PostgreSQL · `pg` · `prom-client` · k6 ·
Prometheus · Grafana · Docker Compose · CloudFormation · Amazon EKS

## Docs

- [`docs/PLAN.md`](docs/PLAN.md) — scope, experiment design, milestones, and
  the resume bullets this project has to earn.

## License

MIT

# Kleya — session handoff

**Last updated:** 2026-12-15  
**Repo:** <https://github.com/arnavsx3/kleya>  
**Local:** `~/Projects/kleya`  
**Branch:** `main` at `9360c9b`, clean and pushed  
**Current state:** M1 is one repeat knee run away from done. Docker Compose is up; the API is running Config C.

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

The Grafana dashboard is provisioned but has **not been visually checked** in a browser yet.

### Load harness

Files: `load/lib.js`, `load/idle.js`, `load/ramp.js`, `load/plateau.js`.

- Open loop only.
- `DEADLINE` sets the main request timeout, e.g. `2s` or `25s`.
- Probe is always 25 s, 5 RPS, tagged `phase=probe`.
- Main load is tagged `phase=load`; `CONFIG` is also tagged.
- `http.setResponseCallback(http.expectedStatuses(200))` — 429 and 5xx are not “expected” for p99.
- `ramp.js`: 10 → 200 RPS over 120 s, then 20 s at 200 RPS. Probe runs 120 s past load.
- `plateau.js`: 90 s at `RATE`, 5 RPS probe 120 s past load. **Not run yet.**
- `idle.js`: 120 s at 5 RPS by default.
- `dropped_iterations == 0` is a threshold; an invalid run is not usable.

Wrappers:

- `scripts/run-idle.sh <A|C>`
- `scripts/run-knee.sh <A|C>`

They rebuild/recreate the API, wait for readiness, capture metadata, run k6, analyze, and save outputs.

Analyzer:

```bash
node scripts/analyze-k6.mjs results/raw/<run>.json \
  --phase load --skip 5 --bin 5 \
  --summary results/raw/<run>.summary.json
```

It reads k6's raw `http_req_duration` points, filters by `phase`, optionally drops requests whose **start** was in the first N seconds, and reports status counts, p99 for 2xx, on-time goodput, and 5 s bins.

**Not implemented yet:** recovery-tail analysis, probe slow threshold, ignoring a probe 429 in the first second after load stop, and the M2 chart.

---

## 3. Results so far

Local machine: **8 vCPU, 7.0 GiB RAM**, k6 co-located with the service. Docker 29.10.1, k6 v2.4.0, Postgres 17. These are **local M1 numbers**, not resume numbers.

| Run | Config | Setup | Result |
|---|---|---|---|
| `idle-C-20261215T084232Z` | C | 120 s, 5 RPS | p99 **205.4 ms**, 599/600 complete, drops 0 |
| `idle-A-20261215T084508Z` | A | 120 s, 5 RPS | p99 **206.5 ms**, 599/600 complete, drops 0 |
| `knee-C-20261215T084724Z` | C | 10→200 RPS over 120 s, 20 s hold, 5 RPS probe | 2xx plateaus **120–121 RPS**; 429s begin around **117 RPS**; admitted p99 **204.1 ms**; 0 drops; 0 5xx |

The “599/600” is the final scheduled iteration being interrupted by the 120 s scenario end, not a dropped iteration.

Idle thresholds for the probe:

- Config A: `1.5 × 206.5 ms ≈ 309.7 ms`
- Config C: `1.5 × 205.4 ms ≈ 308.2 ms`

Committed summaries are under `results/summary/`. Raw k6 output is under `results/raw/` and gitignored.

**C₀ is not final yet.** The first knee run suggests ~120 RPS with the 5 RPS probe active, but it has only been run once.

Important: in the knee k6 summary, `http_req_failed` includes 429s. That is not an error rate for this experiment. Use the analyzer's status breakdown.

---

## 4. M1 remaining

M1 definition: service, warm pool, counter, metrics, k6 script, idle baselines; **C₀ recorded, repeatable, `dropped_iterations == 0`**.

Remaining work:

1. Run the C knee ramp a second time:

   ```bash
   cd ~/Projects/kleya
   docker compose ps
   scripts/run-knee.sh C
   ```

2. Validate the second run:
   - `dropped_iterations: 0`
   - no 5xx
   - 2xx plateau in the same 120–121 RPS range
   - 429 onset in the same range
   - p99 for admitted requests around 204 ms

3. If it agrees, record `C₀` in `docs/PLAN.md` and README, and mark M1 done. If it does not agree, run a third ramp before recording anything.

4. Commit and push the result and docs. Small commits; the user explicitly asked for frequent commits.

Do not call C₀ repeatable from one run.

---

## 5. Next: M2

After M1 closes:

- Use **3 × measured C₀** for the plateau. If C₀ is 120 RPS, that is 360 RPS, not 375.
- Four runs: Config A and C, each with `DEADLINE=2s` and `DEADLINE=25s`.
- Each plateau is 90 s at the rate plus the 120 s probe.
- For A p99, use `--skip 5` to exclude requests that started while the queue was filling. C does not skip.
- p99 is for **2xx admitted load requests only**, excluding the probe.
- On-time goodput is 2xx within 2 s over the 90 s plateau.
- Need to extend the analyzer for:
  - recovery tail = `t(last slow probe) − t(load stop)`
  - slow probe = duration > `1.5 × p99_idle` or failure (5xx/timeout)
  - ignore a probe 429 in the first second after load stop
  - fixed 90 s goodput window (the current analyzer infers span from request times)
- Need the M2 results table and the chart: on-time goodput vs offered load, one line for A and one for C.
- For the 25 s A run, k6 needs many VUs because A queues up to the 10 s pool timeout. If `dropped_iterations > 0`, use 2× instead of 3×, or a bigger load machine. Do not fudge the rate.
- The final cloud run must use a **separate load machine**; local M1/M2 numbers are co-located and are not resume numbers.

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

- Raw k6 data: `~/Projects/kleya/results/raw/` — ~69 MB, gitignored.
- Committed summaries: `~/Projects/kleya/results/summary/`.
- Per-run API logs: `results/summary/*.api.log` — gitignored by `*.log`.
- Smoke leftovers: `/tmp/kleya-*` — disposable.
- OpenCode shell logs: `~/.local/share/opencode/shell/` — managed by the harness.
- Docker volumes: `kleya_pgdata`, `kleya_promdata`, `kleya_grafanadata`.

Current Docker stack is up. The API is Config C. If switching configs:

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

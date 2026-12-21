# Azzurro Autonomous Hotel Operations Controller

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/dependencies-zero%20runtime-2dd4bf)
![Tests](https://img.shields.io/badge/tests-23%20passing-4ade80)
![AI](https://img.shields.io/badge/AI-Hybrid%20(Gemini%20%2F%20OpenAI%20%2F%20Anthropic)-e5a93c)
![API](https://img.shields.io/badge/PMS%20API-rate--limited%20%E2%89%A43%20req%2Fs-60a5fa)

An autonomous Node.js controller that runs a 20-room, 4-floor hotel via the Azzurro Hotel API — handling event-sourced bookings, constraint-based room assignment, SLA-aware cleaning and repairs, guest message triage with safety/refund guardrails, and live human-in-the-loop mid-day notice handling.

## Quick Start

1. **Requirements:** Node.js `>= 20` (tested on `v22.17.0`). Zero external npm dependencies required.
2. **Configure `.env`:**
   ```bash
   cp .env.example .env
   ```
   Set `HOTEL_API_KEY` (and optionally `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` to enable hybrid AI parsing alongside deterministic guardrails).
   > **Security:** `.env`, `state/`, and `overrides.json` are gitignored so your API key and live run logs are never committed to GitHub.
3. **Run tests & full-day simulation:**
   ```bash
   node --test test/*.test.js
   ```
   *(On macOS/Linux or Windows CMD you can also use `npm test`, `npm start`, and `npm run cli -- ...`. If Windows PowerShell blocks `npm.ps1`, run `node` directly as shown here or use `npm.cmd`.)*
4. **Start the controller** (can be started before or after clicking Start on the interview page):
   ```bash
   node src/index.js
   ```
   Then open the live ops console at **http://127.0.0.1:4100**.

## Architecture

```mermaid
flowchart LR
  API["Azzurro Hotel API<br/>(/status, /rooms, /bookings, /events)"]
  Client["apiClient.js<br/>(Priority Queue, <=3 req/s)"]
  Store["stateStore.js<br/>(Event-Sourced + Atomic JSON)"]
  Parsers["parsers.js<br/>(Deterministic Rules & Guardrails)"]
  AI["aiAdapter.js<br/>(Optional Gemini / OpenAI / Anthropic)"]
  Solver["solver.js<br/>(Room Constraint Optimizer)"]
  Sched["scheduler.js<br/>(2 Cleaners / 1 Repair Tech)"]
  Ctrl["controller.js<br/>(Autonomous Loop)"]
  Ov["overrides.json<br/>(Hot-Reloadable)"]
  Dash["dashboard.js<br/>(127.0.0.1:4100)"]
  CLI["cli.js"]

  API <--> Client
  Client <--> Ctrl
  Ctrl <--> Store
  Ctrl --> Parsers
  Parsers <--> AI
  Ctrl --> Solver
  Ctrl --> Sched
  Ov --> Ctrl
  Dash <--> Ctrl
  CLI --> Client
  CLI --> Ov
```

| Module | Responsibility |
| --- | --- |
| `src/apiClient.js` | Priority-queued, rate-limited HTTP client (defaults to 3 req/s, safely under the 5 req/s cap) with retry/backoff, `409` waiting mode, and `hotel_time` tracking. |
| `src/stateStore.js` | Event-sourced state reconciled with `GET /rooms` and stale hourly `GET /bookings`. Persists atomically to `state/state.json` and auto-archives previous days on restart/new run. |
| `src/parsers.js` | Deterministic parser for booking comments (step-free, floors, negations, quiet/lift, rooms, group adjacency), guest messages (all 8 topics, repair needs, escalation), refund-promise scrubbing, and mid-day notices. |
| `src/aiAdapter.js` | Optional zero-dep REST adapter for Gemini, OpenAI, or Anthropic. Deterministic safety/refund rules always wrap AI outputs so escalation and "never promise a refund" guarantees cannot be bypassed. |
| `src/solver.js` | Constraint-based room assignment solver (greedy + eviction swap + local search 1-move/2-swap). Protects floor 1 and family inventory, handles group same-floor/adjacency, and never moves staying guests unless a room is blocked, vacated, uninhabitable, or violates a hard constraint. |
| `src/scheduler.js` | SLA-aware dispatcher for 2 cleaners (30m job, 4h SLA, never enters occupied rooms) and 1 repair technician (45m job, 2h SLA, safety-first queue). |
| `src/controller.js` | Main orchestration loop coordinating polling, event ingestion, message replies (<30m SLA for safety), room assignment, repairs, cleanings, and notice handling. |
| `src/overrides.js` | Hot-reloadable `overrides.json` merged over notice-derived auto-overrides (manual overrides always win). |
| `src/dashboard.js` + `src/dashboard.html` | Built-in live web ops console (binds to `127.0.0.1` only): 4×5 floor grid, prominent notice banner with Undo, 1-click floor/room/elevator/cleaner overrides, manual API actions, bookings, messages, and event stream. |
| `src/cli.js` | Fast command-line helper for inspecting the API or applying overrides mid-run. |

## Handling a Mid-Day Notice (25 Points)

When a `notice` event arrives:
1. The controller rings a console alert, logs a bright banner, and displays the full plain-English notice prominently at the top of `http://127.0.0.1:4100`.
2. High-confidence structured notices (vacate/close floor or room, no cleaning on floor/room, lift out of service, cleaner sick, repair unavailable, noisy floor) are auto-applied as traceable `autoOverrides` (which you can undo in 1 click from the dashboard).
3. For unexpected or nuanced notices, update instantly via **either**:
   - **Dashboard:** `http://127.0.0.1:4100` (toggle floor blocks, elevator outage, cleaner count, repair availability, or run manual `assign`/`clean`/`repair`)
   - **CLI:**
     ```bash
     npm run cli -- vacate-floor 3
     npm run cli -- block-room 202
     npm run cli -- elevator-down
     npm run cli -- max-cleaners 1
     npm run cli -- assign B12 204
     npm run cli -- clean 103
     npm run cli -- repair 301
     ```
   - **Hot-reloaded file:** Copy `overrides.example.json` to `overrides.json` and edit — reloaded every loop tick without restarting!


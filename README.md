# 🛡️ Night Watch — Real-Time Banking Fraud Rule Engine

**RUET CSE Fest 2K27 · Byte City AI Hackathon · Mission 01**  
**Live Service:** [`https://team-gupto.onrender.com`](https://team-gupto.onrender.com)

Night Watch is a deterministic, zero-external-latency real-time fraud detection and ledger engine built in **Node.js (Express)**. Designed to survive high-concurrency rush-hour bursts, congested mobile networks (out-of-order, duplicated, and dropped packets), and mid-night natural-language rule replacements without external LLM API rate limits or timeout risks.

---

## Table of Contents

1. [Tech Stack & AI Tools Disclosure](#1-tech-stack--ai-tools-disclosure)
2. [Architectural Highlights](#2-architectural-highlights)
3. [System Architecture & Data Flow](#3-system-architecture--data-flow)
4. [Project Structure](#4-project-structure)
5. [Deterministic Natural-Language Rule Compiler (`ruleCompiler.js`)](#5-deterministic-natural-language-rule-compiler-rulecompilerjs)
6. [Out-of-Order Reorder Buffer & Idempotency (`sessionStore.js`)](#6-out-of-order-reorder-buffer--idempotency-sessionstorejs)
7. [Feature & Fact Engine (`features.js`)](#7-feature--fact-engine-featuresjs)
8. [7-Step Decision Pipeline & Bank Mechanics (`pipeline.js`)](#8-7-step-decision-pipeline--bank-mechanics-pipelinejs)
9. [Strict Input Validation (`validator.js`)](#9-strict-input-validation-validatorjs)
10. [API Contract](#10-api-contract)
11. [Local Setup & Verification Suites](#11-local-setup--verification-suites)

---

## 1. Tech Stack & AI Tools Disclosure

* **Runtime & Framework:** Node.js (`v18+`) with Express (`^4.21.2`) and native Node standard library modules (`crypto`, `assert`, `http`).
* **Hosting:** Render Web Service (single persistent container instance, Singapore region).
* **Rule Engine Approach:** Hand-written deterministic lexical & recursive-descent rule compiler (`Rule Language §1.7` & `§2`), permitted under *Problem Statement §02* for deterministic, sub-millisecond evaluation without external runtime API latency.
* **AI Coding Assistants Used (per Rulebook §3.1 & §4.1):**
  * **Claude (Anthropic):** Used during development for initial module scaffolding, deterministic parser structure, and validation logic.
  * **Gemini / Google AI Studio (Google):** Used during development for specification cross-checking, edge-case auditing, and adversarial test generation.
  * **Runtime AI Calls:** None (`0` external API dependencies at runtime).

---

## 2. Architectural Highlights

* **Zero Runtime LLM Latency (`< 1 ms` Compilation):** Instead of relying on external LLM APIs that risk `429` rate limits or `8 s` HTTP timeouts during the 48-hour evaluation window, Night Watch compiles spoken English rules directly into deterministic ASTs using a multi-stage lexical and recursive-descent parser mapped to the official Keyword Table (`Rule Language §1.7` & `§2`), memoized globally via SHA-256 hashes of `rule.text`.
* **Race-Condition-Free Concurrency:** By leveraging Node.js's single-threaded event loop with synchronous in-memory state transitions between async I/O boundaries, 30-request rush-hour bursts targeting the same account execute sequentially without race conditions, double-spends, or lock contention.
* **Bounded Out-of-Order Reassembly:** Per-`session_id` sequence buffers reorder congested network waves (`seq = 1..N`) using arrival-anchored `gap_timeout_ms` timers (`1500 ms`), ensuring lost events never stall subsequent requests past the `8 s` HTTP timeout while strictly enforcing `409 STALE_SEQ` and `409 PAYLOAD_MISMATCH`.
* **Memory-Bounded Multi-Session Isolation:** Every simulated night (`session_id`) maintains isolated accounts, rule versions, hold quotas, freeze states, and event histories, automatically garbage-collected 2 minutes after `SESSION_END` (or 15 minutes of inactivity).

---

## 3. System Architecture & Data Flow

```text
POST /decide
     │
     ▼
┌──────────────────────────────────────────────────────────┐
│ 1. Strict Schema & Type Validator (validator.js)         │
│    └─ Rejects 400 (MALFORMED_JSON, MISSING_FIELD,        │
│       INVALID_FIELD, UNKNOWN_TYPE, UNKNOWN_SESSION,      │
│       UNKNOWN_ACCOUNT) BEFORE mutating state or seq      │
└────────────────────────────┬─────────────────────────────┘
                             │ Valid
                             ▼
┌──────────────────────────────────────────────────────────┐
│ 2. Reorder Buffer & Idempotency Gate (sessionStore.js)   │
│    ├─ Already processed? ─► Same payload: Cached Reply   │
│    │                     └─ Diff payload: 409 MISMATCH   │
│    ├─ seq < next_seq?    ─► 409 STALE_SEQ                │
│    ├─ seq > next_seq?    ─► Buffer + gap_timeout_ms      │
│    └─ seq === next_seq?  ─► Execute & Drain Contiguous   │
└────────────────────────────┬─────────────────────────────┘
                             │ In-Order Event
                             ▼
┌──────────────────────────────────────────────────────────┐
│ 3. Synchronous Execution & 7-Step Pipeline (pipeline.js) │
│    ├─ SESSION_START / RULES_UPDATE ─► ruleCompiler.js    │
│    ├─ ANALYST_VERDICT              ─► Settle Hold/Fraud  │
│    ├─ Money-In (SALARY/REMITTANCE) ─► Credit & APPROVE   │
│    └─ Money-Out (TRANSFER/MFS/CARD/BILL):                │
│         Step 2: Frozen Account Check  ─► ACCOUNT_FROZEN  │
│         Step 3: Available Funds Check ─► INSUFFICIENT    │
│         Step 4: Compute Facts & Eval Rules (features.js) │
│         Step 5: Dhaka-Hour Hold Capacity Quota           │
│         Step 6: Permanent Account FREEZE Action          │
│         Step 7: Commit Balance, Record History & Cache   │
└──────────────────────────────────────────────────────────┘
```

---

## 4. Project Structure

| File | Responsibility |
| :--- | :--- |
| `index.js` | Express HTTP server exposing `GET /health` and `POST /decide`, plus malformed JSON syntax error handling. |
| `validator.js` | Stateless pre-execution validation for envelope fields, timestamps (`+06:00`), enums, customer/counterparty/merchant blocks, and account existence (`400` errors). |
| `sessionStore.js` | Per-`session_id` isolated state store, canonical JSON idempotency cache, `seq` reorder buffer, arrival-anchored `gap_timeout_ms` scheduler, and TTL cleanup. |
| `ruleCompiler.js` | Deterministic natural-language rule parser (`English text` $\rightarrow$ `{when, then, stop}` AST), SHA-256 compilation cache, and `422 COMPILATION_FAILED` handling. |
| `features.js` | Computes all **8 built-in facts** and **39 sliding-window `f.*` features** over `[t - W, t]` in `seq` order with strict type and missing-value semantics. |
| `pipeline.js` | Implements the 7-step money-out decision pipeline, priority/ID rule evaluation, Dhaka-clock hourly hold capacity, `FREEZE` propagation, and `ANALYST_VERDICT` settlement. |
| `test_night0.js` | Automated integration test replaying `Night_Watch_Night_0.json` (`S-014` / `P-03`) including out-of-order `[4, 3]` wave delivery. |
| `test_edge_cases.js` | Targeted verification for `400` non-consumption of `seq`, strict type mismatch (`true !== 1`), hold capacity overflow, `STALE_SEQ`, and `FREEZE` mechanics. |
| `test_torture.js` | End-to-end stress suite validating all 39 features, 8 built-in facts, Unicode NFC normalization, 30-request rush-hour bursts, multi-gap HTTP waves, and cross-session isolation. |

---

## 5. Deterministic Natural-Language Rule Compiler (`ruleCompiler.js`)

Rules arrive inside `SESSION_START` and `RULES_UPDATE` events as spoken English strings following `Rule Language §1.7`. `ruleCompiler.js` compiles each enabled rule through a 5-stage pipeline:

1. **String & Parenthetical Protection:** Extracts double-quoted literals (preserving exact case, spaces, and Bangla/Unicode characters) into indexed placeholders (`⟦s0⟧`, `⟦s1⟧`) and strips explanatory parentheticals while retaining inclusion qualifiers.
2. **Outcome Extraction:** Parses decision (`approve` $\rightarrow$ `APPROVE`, `hold` $\rightarrow$ `HOLD`, `decline` $\rightarrow$ `DECLINE`), fraud family (`ACCOUNT_TAKEOVER`, `MULE_ACTIVITY`, `SOCIAL_ENGINEERING_SCAM`, `CARD_TESTING`, `DORMANT_REACTIVATION`, or `NONE`), `freeze the account`, and `stop` flag (`don't check any further rules` vs. `keep checking the rest`) regardless of whether the outcome appears at the start or end of the sentence.
3. **List Protection:** Captures `is one of`, `is none of`, and `contains any of these, ignoring case:` lists (including empty lists) into indexed placeholders (`⟦l0⟧`).
4. **Boolean Grouping AST:** Resolves nested logical structures (`both ... and ...`, `either ... or ...`, `all of these:`, `any one of these:`, `three things come together:`, `it is not the case that ...`, and multi-sentence rules) into `{all: [...]}`, `{any: [...]}`, and `{not: ...}` nodes.
5. **Leaf Fact & Operator Binding:** Maps natural-language phrases to the exact Keyword Table identifier (`event.*`, built-in facts, or `f.*`), distinguishes exclusive vs. inclusive windows (`f.out_sum_30m` vs. `f.out_sum_30m_inc`, `f.payers_60m` vs. `f.senders_to_cp_60m`), binds comparison operators (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any`, `is_missing`), and maps uncataloged concepts to `unknown.fact` (which evaluates cleanly as missing rather than failing compilation).

* **Caching:** Every unique `rule.text` is hashed with `SHA-256` and cached in memory across sessions.
* **Compilation Failure (`422`):** If a ruleset fails compilation, `POST /decide` returns `422 {"error": "COMPILATION_FAILED"}`, consumes its `seq` turn, and either falls back to `ruleset.default` (on `SESSION_START`) or preserves the previous ruleset (on `RULES_UPDATE`).

---

## 6. Out-of-Order Reorder Buffer & Idempotency (`sessionStore.js`)

Because mobile network congestion delivers events out of order, twice, or drops them entirely:

* **Canonical Idempotency:** Every incoming event is serialized into a deterministic, recursively key-sorted JSON string.
  * If `seq` was already processed (or is currently waiting in the buffer) with an **identical payload**, the exact cached response is returned—even if a `RULES_UPDATE` occurred in the meantime.
  * If `seq` arrives with a **different payload**, the engine returns `409 {"error": "PAYLOAD_MISMATCH"}`.
* **Contiguous Sequence Reassembly:**
  * Events arriving at `seq === next_seq` execute immediately and drain any contiguous buffered events (`next_seq + 1`, `next_seq + 2`, ...).
  * Events arriving at `seq > next_seq` are held in `session.buffer` with their HTTP response resolvers.
* **Arrival-Anchored Gap Timeout:** A timer anchored to the earliest buffered packet's arrival timestamp (`Math.max(0, gap_timeout_ms - (Date.now() - minArrivedAt))`) skips missing slots once `gap_timeout_ms` (`1500 ms`) elapses, ensuring multi-gap bursts resolve within a single timeout window rather than cascading past the `8 s` HTTP timeout.
* **Late Arrivals:** Any event arriving for a skipped `seq < next_seq` immediately receives `409 {"error": "STALE_SEQ"}`.

---

## 7. Feature & Fact Engine (`features.js`)

For every event that reaches Step 4 of the decision pipeline, `features.js` computes only the built-in facts and `f.*` features referenced by **enabled** rules in the active ruleset (`null` when missing; `event.*` fields and disabled-rule facts are excluded from the response `facts` object):

* **8 Built-in Facts:** `account.balance`, `txn.hour` (Dhaka `UTC+06:00`), `txn.geo_is_home`, `txn.amount_pct_of_monthly_avg` (`floor(amount * 100 / max(1, avg_monthly_out))` using `BigInt` precision), `counterparty.is_new`, `counterparty.first_seen_days` (Dhaka calendar day difference), `counterparty.confirmed_fraud`, and `counterparty.mins_since_beneficiary_add`.
* **39 Sliding-Window Features (`f.*`):**
  * **Counts & Sums:** `f.bills_20m`, `f.card_30m`, `f.card_cnt_5m`, `f.card_count_10m`, `f.card_txn_15m`, `f.small_card_10m`, `f.cash_count_60m`, `f.cashouts_10m`, `f.cust_amt_60m`, `f.dev_big_60m`, `f.dev_fail_30m`, `f.failed_25m`, `f.failed_logins_{20,30,45,60}m`, `f.out_cnt_60m`, `f.out_count_{10,15,20,25,30}m`, `f.out_new_sum_90m`, `f.out_sum_30m_inc`, and `f.out_sum_{15,30,60,90}m`.
  * **Maximums:** `f.card_max_120m` (inclusive), `f.card_max_30m`, `f.cash_max_45m`, and `f.tr_max_60m`.
  * **Distinct Entity Counts:** `f.agents_90m` (inclusive), `f.cp_senders_30m` (inclusive), `f.dev_people_60m`, `f.devices_60m`, `f.payers_60m`, `f.senders_15m` (inclusive), and `f.senders_to_cp_60m` (inclusive).
  * **Recency & Latest Values:** `f.mins_since_device_change`, `f.mins_since_fail`, `f.mins_since_login`, `f.mins_since_out`, `f.mins_since_reset`, `f.mins_since_sim_swap`, `f.last_memo`, `f.last_out_memo`, `f.last_reset_method`, and `f.new_device`.
* **Strict Type & Unicode Semantics:** No implicit type coercion (`true !== 1`), missing values evaluate to `false` for all operators except `is_missing`, and `contains_any` applies `.normalize('NFC').toLowerCase()` to both sides.

---

## 8. 7-Step Decision Pipeline & Bank Mechanics (`pipeline.js`)

* **Non-Money Events:** Return `{"decision": "ACK", "reason_codes": ["NONE"], "matched_rules": [], "actions": []}`.
  * `ANALYST_VERDICT` resolves open holds (`FRAUD` refunds reserved funds to the sender; `LEGIT` captures the hold and credits the recipient on `INTERNAL` transfers) and permanently flags `counterparty.confirmed_fraud = true` whenever `verdict === "FRAUD"` references a `TRANSFER`.
* **Money-In (`SALARY_CREDIT`, `REMITTANCE_IN`):** Immediately credits `account_id` (even if frozen) and returns `APPROVE` with `["NONE"]`.
* **Money-Out (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`):**
  1. **Account Freeze Check:** Returns `DECLINE` with `["ACCOUNT_FROZEN"]` if `account.frozen` is true.
  2. **Available Balance Check:** Returns `DECLINE` with `["INSUFFICIENT_FUNDS"]` if `account.balance < amount`.
  3. **Rule Evaluation:** Evaluates enabled rules sorted by ascending `priority` (tie-broken by ascending `id`), accumulating `matched_rules` and `reason_codes` until a matching rule has `stop: true` (or falling back to `ruleset.default`).
  4. **Analyst Hold Capacity:** Enforces `hold_capacity_per_hour` per Dhaka clock hour (`YYYY-MM-DDTHH`). If full, downgrades `HOLD` to `APPROVE` with `reason_codes: ["HOLD_CAPACITY_EXCEEDED"]` while preserving `matched_rules`.
  5. **Freeze Execution:** If final decision is `DECLINE` and any matched rule specifies `freeze: true`, emits `{"type": "FREEZE", "account_id": ...}` in `actions` and locks the account for the remainder of the night.
  6. **Ledger Settlement & Response:** Debits (`APPROVE`) or reserves (`HOLD`) funds, credits `INTERNAL` transfer recipients immediately on `APPROVE`, records the event in `session.history`, and returns `balance_after`, `facts`, and `explanation`.

---

## 9. Strict Input Validation (`validator.js`)

All invalid requests fail fast with HTTP `400` **without mutating session state or consuming a `seq` turn**:

| HTTP Status | Error Code | Trigger Condition |
| :--- | :--- | :--- |
| `400` | `MALFORMED_JSON` | Unparseable JSON body or non-object root (e.g., array or primitive). |
| `400` | `MISSING_FIELD` | Any required envelope, customer, counterparty, merchant, beneficiary, or config field is absent or `null`. |
| `400` | `INVALID_FIELD` | Wrong JSON type, non-positive `amount`/`seq`, invalid `+06:00` calendar timestamp, or unknown enum (`rail`, `entry_mode`, `segment`, `age_band`, `verdict`). |
| `400` | `UNKNOWN_TYPE` | `type` is a string not among the 15 supported event types. |
| `400` | `UNKNOWN_SESSION` | Event received for a `session_id` that has not completed `SESSION_START`. |
| `400` | `UNKNOWN_ACCOUNT` | `account_id` (or `counterparty.account_id` on an `INTERNAL` transfer) is absent from `config.accounts`. |
| `409` | `PAYLOAD_MISMATCH` | Duplicate `seq` delivered with a different canonical payload. |
| `409` | `STALE_SEQ` | Event delivered for a `seq` slot already skipped after `gap_timeout_ms`. |
| `422` | `COMPILATION_FAILED` | Uncompilable English rule text in `SESSION_START` or `RULES_UPDATE`. |

---

## 10. API Contract

### `GET /health`
Returns HTTP `200` once the server is ready to accept simulated nights:
```json
{
  "status": "ok"
}
```

### `POST /decide`
Accepts a single JSON event envelope (`session_id`, `seq`, `type`, `ts`, `received_at`, plus type-specific fields) and returns the synchronous decision payload:
```json
{
  "decision": "HOLD",
  "reason_codes": ["ACCOUNT_TAKEOVER"],
  "matched_rules": ["R-ATO-03"],
  "actions": [],
  "balance_after": 65000,
  "facts": {
    "f.mins_since_sim_swap": 15,
    "counterparty.is_new": true,
    "f.out_count_10m": 0,
    "f.failed_logins_45m": 2
  },
  "explanation": "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true, f.out_count_10m=0, f.failed_logins_45m=2."
}
```

---

## 11. Local Setup & Verification Suites

### Prerequisites
* **Node.js** `v18+` (tested on Node `v24` / `v25`)

### Installation & Running
```bash
npm install
npm start
```
The server binds to `0.0.0.0:${PORT || 3000}`.

### Running Automated Tests
```bash
# 1. Verify exact output against the official Night 0 practice dataset (S-014 / P-03)
node test_night0.js

# 2. Verify validation precedence, hold capacity overflow, STALE_SEQ, and FREEZE
node test_edge_cases.js

# 3. Run full torture suite (all 39 features, 8 built-in facts, Unicode NFC, 30-req concurrency, multi-gap HTTP waves)
node test_torture.js
```
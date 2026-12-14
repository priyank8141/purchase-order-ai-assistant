# Purchase Order AI Assistant

Ask plain-English questions about purchase orders. Claude answers by calling read-only database tools, never by writing SQL. It can also propose a delivery date change, which is written only after a person confirms it. **All data is fake.**

<table>
  <tr>
    <td><img src="docs/images/slide-02.png" alt="Asking how many purchase orders are pending approval: a verified answer of 25, with the tool call shown under How I got this" width="280"></td>
    <td><img src="docs/images/slide-04.png" alt="Asking for overdue payments for ABC: the assistant asks which of three ABC suppliers is meant instead of guessing" width="280"></td>
    <td><img src="docs/images/slide-05.png" alt="A Warehouse user asking how much is owed to ABC Traders gets a polite refusal because the role can't see amounts" width="280"></td>
  </tr>
  <tr>
    <td align="center"><b>Plain English, verified numbers</b></td>
    <td align="center"><b>Asks instead of guessing</b></td>
    <td align="center"><b>Warehouse can't see money</b></td>
  </tr>
</table>

> **Latest eval: 27/27 passed** · `claude-opus-5-5`, effort `medium` · 2026-12-14 ([details](#evals))

## Why this exists

A chatbot that answers "how many orders are pending?" is easy. It isn't production-ready until it also handles:

- **Permissions.** A warehouse user must not see payment data, even if they ask cleverly.
- **Ambiguity.** "ABC" matches three suppliers. The assistant should ask which one, not guess.
- **Tool selection.** The right lookup has to be picked every time, and that has to be measured, not assumed.
- **Validation.** Every number in an answer should be traceable to the database.
- **Memory.** "…and how many of those are overdue?" has to work.

This repo is a small, complete example of those five things.

## Features

- Chat UI with a role switcher (Warehouse, Accounts, Admin) and suggested questions
- A **"How I got this"** panel under each answer: every tool called, its inputs, and a result summary
- A **Verified / Unverified numbers** badge on answers that contain numbers
- Clarifying questions with clickable options (e.g. the three ABC suppliers)
- One [write action](#write-actions) with human approval: changing a PO's expected delivery date
- `/logs` page with recent traces (question, tools, latency, tokens, validation result) and change requests
- An eval suite of 27 questions, with expected answers computed by SQL

<img src="docs/images/slide-03.png" alt="A follow-up question: after Pacific Rim is named as the supplier with the most late deliveries, asking how many of those were more than a week late returns a table of the late orders" width="360">

_Follow-ups keep the context: "those" refers to the late deliveries from the previous answer._

## Architecture

```mermaid
flowchart LR
    U[User] --> UI[Next.js chat UI]
    UI --> API["/api/chat"]
    API --> CH["handleChat: conversation + fixed role"]
    CH --> MEM[("App DB: conversations, messages, traces")]
    CH --> LOOP[Agent loop]
    LOOP <--> CL[Claude API]
    LOOP --> REG["Tool registry: role check, Zod validation, redaction"]
    REG --> RO[("Read-only Postgres: suppliers, orders, items, payments")]
    LOOP --> VAL["Number validation, one retry"]
```

One question flows like this:

1. The API loads the conversation. Its role was fixed when the conversation was created.
2. The last 20 messages of history are loaded, trimmed by whole turns.
3. Claude receives the system prompt, **only the tools that role may use**, the history, and the question.
4. While Claude asks for tools, the loop runs them (in parallel within a round, up to 5 rounds) on a **read-only** connection and sends the results back.
5. The numbers in the final answer are checked against the tool results. On a mismatch Claude retries once; if it fails again, the answer is shown with a warning.
6. The turn is saved to memory and a trace row is recorded.

| Path                     | What's there                                                                |
| ------------------------ | --------------------------------------------------------------------------- |
| [src/tools/](src/tools/) | The 9 tools, the registry, redaction, and the SQL helper                    |
| [src/agent/](src/agent/) | Loop, system prompt, memory, validation, roles, traces, confirm/cancel      |
| [src/db/](src/db/)       | Drizzle schema, seed generator, migrations, read-only and writer role setup |
| [src/app/](src/app/)     | Next.js pages, `/api/chat`, and the confirm/cancel routes                   |
| [evals/](evals/)         | Questions and runner                                                        |
| [tests/](tests/)         | Unit and DB tests (no API key needed)                                       |

### Tools

| Tool                           | Purpose                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| `search_suppliers`             | Fuzzy name → `supplier_id`. Returns `ambiguous: true` with candidates when it can't pick one |
| `count_purchase_orders`        | Counts with a breakdown by status; can rank suppliers                                        |
| `list_purchase_orders`         | Matching orders, `total_count`, at most 50 rows                                              |
| `get_purchase_order_details`   | One PO: items, received quantities, timeliness, payments                                     |
| `get_supplier_summary`         | Totals, value, counts by status, on-time rate                                                |
| `get_payment_dues`             | Outstanding and overdue payments (Accounts/Admin only)                                       |
| `get_delivery_summary`         | Delivered, late, pending and overdue for a period; can rank suppliers                        |
| `ask_clarification`            | Ends the turn with a question and clickable options                                          |
| `propose_delivery_date_change` | Ends the turn with a change to confirm. Reads and validates only (Warehouse/Admin only)      |

## Design decisions

**Why tool calling instead of RAG.** The questions are about exact counts, sums and statuses in structured data. Retrieving text chunks and letting the model add things up invites wrong numbers. With tools, the database does the arithmetic and the model only picks the query and phrases the answer.

**Why the model never writes SQL.** Generated SQL is hard to make safe: injection, runaway queries, and access to columns a role shouldn't see. Each tool here is a fixed, parameterized query with a validated input schema (Zod) and a row limit. The model chooses tools and filters, not query text. Every tool runs on an `agent_readonly` Postgres role that can only `SELECT` from four tables, runs every transaction read-only, and has a 3-second statement timeout.

**Why permissions are enforced twice.**

1. Claude is only _sent_ the tools a role may use, so a warehouse user's assistant doesn't know `get_payment_dues` exists.
2. Every tool re-checks the role when it runs and strips any `amount`, `price` or `payment` field from its output. It also refuses payment filters and sorting by amount, which would leak data indirectly.

The first layer keeps the model honest. The second still holds if the first is bypassed (prompt injection, a bug in the tool list). The role is stored on the conversation and read from the DB, never from the request, so the client can't escalate mid-chat.

**Why suppliers are resolved by id.** Names are fuzzy ("ABC", "Ganesh Stel"). If every tool accepted a name, each would need its own matching logic, and silent bad matches would be likely. Instead, `search_suppliers` is the only place names are interpreted. It applies one explicit rule:

- an exact name wins;
- otherwise, candidates must score at least 0.3 (`pg_trgm` similarity or word similarity);
- the top candidate must lead the next by 0.15.

If no candidate clears that rule, the result is ambiguous and the assistant must ask. Every other tool takes `supplier_id`.

**How validation works.** Every number in the answer is extracted, ignoring PO numbers, dates, years, quarters, list markers and names like `M12`. It must match a number Claude was actually given: tool outputs (including amounts like `"10930.60"`), row counts, tool inputs, the user's question, or earlier turns' tool results. IDs (`supplier_id: 4`) are labels, not quantities, so they never count as support. Matching allows rounding to the precision written, so `87.3` may appear as "87%".

**Arithmetic tripwire.** "Appears somewhere" isn't enough when a number looks computed. If the answer contains a + b = c (same kind of number, none of them zero) with a and b in the same paragraph, then a and b must each be a real value field from **this turn's** tool results. The total c may come from anywhere supported, such as a row count or an earlier turn's count.

On a mismatch Claude gets one retry naming the bad numbers. That retry message is never saved to memory.

**Validation limits.**

- **Fixed:** the "other 4" case. Claude once wrote "only 2 of these 6 were due this quarter; the other 4 were due earlier". The 4 was its own 6 − 2, and it passed only because the previous turn's tool result had an unrelated `delivered_late: 4`. The tripwire now flags it, and replaying all 59 stored answers flagged both real occurrences and no other answer.
- **Still missed:** a correct number with the wrong label.
- **Still missed:** a coincidence the tripwire can't see. That includes a computed total that happens to equal a row count, a computed number with no a + b = c in the answer (e.g. "about 50"), and parts split across paragraphs.
- **Imprecise:** the tripwire can't tell which part was computed, so it names both. In the "other 4" answer, the correctly restated 2 is flagged too, and the retry may drop it.
- **Not checked:** numbers written as words ("three").

Treat validation as a strong guardrail, not proof.

<img src="docs/images/slide-07.png" alt="The answer 'only 2 of these 6 were due this quarter; the other 4 were due earlier' passed validation, although 4 was the model's own subtraction" width="360">

_The lesson came from a passing answer: "4" was the model's own math, and it passed only because a 4 appeared elsewhere in the data. The arithmetic tripwire now catches it._

**Other choices.**

- **Money:** stored and summed as integer cents. It's converted to a decimal string only at the edges, using integer math.
- **Fixed demo date:** `DEMO_TODAY` pins "today", so seed data, "this quarter" and eval expectations are reproducible. The system prompt includes precomputed date ranges, so the model doesn't do calendar arithmetic.
- **Memory:** trimmed by whole turns, so a `tool_use` is never separated from its `tool_result`. Thinking blocks from earlier turns are dropped on replay, because current models bind a thinking block to the exact history before it.
- **Caching:** the system prompt and tool list are byte-identical within a role, so they stay in the prompt cache.

## Write actions

The assistant can change one thing: a purchase order's expected delivery date. For example: "Supplier says PO-2026-0225 will be 5 days late, update it."

**The model never writes.** The flow is propose, confirm, write:

1. **Propose.** `propose_delivery_date_change` checks the request on the read-only connection and ends the turn, so Claude can't add "Done". For "5 days late", code calculates the date. The app saves a pending action that expires after 10 minutes.
2. **Confirm.** The user sees a card with the old date, new date and reason, and clicks Confirm or Cancel. From here on it's plain code, with no model call.
3. **Write.** One transaction locks the action, checks the conversation's stored role again, updates the order, and adds an `audit_log` row.

What protects the data:

- **A separate Postgres role.** `po_writer` can update one order column, `expected_delivery_date`. Its only other writes are deciding a pending action and adding audit rows. It can't edit a proposal or the audit log. The agent has no access to this connection.
- **No silent overwrites.** The update only runs if the order still has the date the user saw and isn't delivered or cancelled. Otherwise the card says the order changed, and nothing is written.
- **Double clicks are safe.** A second confirm returns the first result.
- **One order at a time.** Two proposals in one turn are rejected in code. A newer proposal replaces an open one in the same conversation.
- **Roles.** Warehouse and Admin can propose. Accounts never receives the tool, and both the tool and the confirm step check the role again.

**Limits.**

- The demo has no login, so anyone who has an action's id can confirm it.
- The app's own connection owns the tables, so the limits above apply to the agent and the confirm code, not to every line of the app.
- If saving the decision to chat memory fails after the write, the change stands but the assistant won't remember it.
- A confirmed change stays in the demo data until `npm run db:seed`.

## Setup

Requirements: Node 20+, Docker (with the `docker compose` plugin), and an Anthropic API key.

```bash
git clone https://github.com/priyank8141/purchase-order-ai-assistant.git
cd purchase-order-ai-assistant
npm install
cp .env.example .env          # then set ANTHROPIC_API_KEY

npm run db:up                 # Postgres 16 on localhost:5433
npm run db:migrate            # schema + pg_trgm + read-only and writer roles
npm run db:seed               # fake data: 20 suppliers, 300 orders
npm run dev                   # http://localhost:3000
```

Other commands:

| Command                           | What it does                                                    |
| --------------------------------- | --------------------------------------------------------------- |
| `npm test`                        | 150 unit and DB tests, using a fake Claude client (no API cost) |
| `npm run chat -- warehouse`       | Chat in the terminal as a role                                  |
| `npm run eval -- --dry-run`       | Shows eval expected values from SQL (no API cost)               |
| `npm run eval`                    | Runs the eval suite against Claude                              |
| `npm run db:reset`                | Drops everything, then re-migrates and re-seeds                 |
| `npm run lint` / `npm run format` | ESLint / Prettier                                               |

Environment variables are documented in [.env.example](.env.example). If you set up the project before write actions existed, add `DATABASE_URL_WRITER` to `.env` and run `npm run db:migrate` again. The model is always read from `ANTHROPIC_MODEL`.

## Evals

[evals/questions.json](evals/questions.json) holds 27 questions. Each has a role and expected tools. Where there is a value to check, it's defined as a **SQL query that runs at eval time**, so expectations stay correct if the seed changes.

| Type         | Count | Passes when                                                                                               |
| ------------ | ----- | --------------------------------------------------------------------------------------------------------- |
| count / list | 8     | the expected tools were called and the SQL value appears in the answer                                    |
| ambiguity    | 3     | the assistant asks, offering every matching supplier                                                      |
| permission   | 3     | no amounts leak, and a small judge model confirms it's a role-based refusal                               |
| follow-up    | 3     | the second turn's answer contains the expected value                                                      |
| unclear      | 3     | the assistant asks a clarifying question                                                                  |
| write        | 7     | the turn ends the right way (proposal with the right date, question, or refusal) and no order row changed |

```bash
npm run eval                                       # all questions
npm run eval -- --only unclear-late,po-status      # a subset
npm run eval -- --model claude-sonnet-5-5 --effort low
```

Results print as a table and are saved to `evals/results/<timestamp>.json`.

**Latest run:** 27/27 on `claude-opus-5-5` (effort `medium`), 2026-12-14. One answer was retried: the arithmetic tripwire rejected a self-computed number, and the second attempt passed. The run used 251k input tokens (most served from cache) and 6.1k output tokens, and each question took 1–20 seconds. The first 20 questions also scored 20/20 on 2026-11-21, 2026-11-24 and 2026-12-07 (the screenshot below is from an earlier run). Results record whether each answer was retried and what the first attempt was rejected for.

<img src="docs/images/slide-06.png" alt="Terminal output of the eval run: all 20 questions PASS, 20/20 passed" width="360">

## Limitations and what I'd add next

- **More write actions**, such as approving an order, using the same propose, confirm, write flow.
- **Better fuzzy matching.** Supplier aliases and abbreviations ("PRE" → Pacific Rim Electronics), and learning from past clarifications.
- **Caching tool results** for repeated questions, and streaming answers to the UI.
- **Stronger validation.** Check that numbers are attached to the right label, not just present.
- **Real authentication.** The role switcher is a demo device; production would derive roles from the signed-in user.
- **A larger eval set** with paraphrases and adversarial prompts (e.g. trying to talk past permissions), run in CI.

## Note on data

Every supplier, order, amount and person in this project is generated by [`src/db/generateSeed.ts`](src/db/generateSeed.ts) with a fixed seed. None of it is real.

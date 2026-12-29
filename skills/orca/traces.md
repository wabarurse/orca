# orca traces

`~/.orca/traces.jsonl` (`orca traces path`) is the one global log of model calls, tool calls, retries and agent
runs of every chat on this device. One JSON object per line, append-only, each line self-contained. Read it with jq
or DuckDB; orca never rewrites it except when `orca traces migrate` (or the first write after an update) moves the
old `~/.orca/usage.jsonl` in.

## Fields

Every line: `v` (schema version), `at` (ISO time the line was written, at the end of the call), `kind`, `build`,
and the ids `traceId`, `spanId`, `parentSpanId`, `conversation`, `agent`, `bubble`. A missing value is `null`.

| v | Lines |
| --- | --- |
| 2 | written by this version |
| 1 | moved from usage.jsonl: the old fields unchanged (`project` is the conversation, model `id`, tool `call`, retry `requestId`), the new ids `null`; a line that was not JSON is `{"kind":"unparsed","raw":...}` |

Ids: one `traceId` per user request (an orchestrator turn; a worker spawned during it keeps that trace).
`parentSpanId` chains a tool call to the model call that asked for it, a model call to its agent run, a worker's agent
run to the `subagent` call that spawned it (`null` for an orchestrator turn). A tool call's `spanId` is the provider's
call id; a model call's `spanId` is also the id of its `model` span in the chat's `spans.jsonl`.

| kind | Fields |
| --- | --- |
| `model` | `purpose` (`agent`, `compaction`, `rolling-summary`, `rolling-summary-repair`, `web-search`), `provider`, `account`, `model`, `effort`, `fast`, `ok`, `cancelled`, `durationMs`, `ttftMs`, `decodeTps`, `usage` {`input`, `cachedInput`, `cacheWriteInput`, `output`, `reasoning`}, `cacheTtl`, `contextTokens`, `stop`, `toolCalls`, `toolNames`, `retries`, `errorKind`, `errorReason`, `httpStatus`, `oauthStatus` |
| `tool` | `tool`, `readOnly`, `ok`, `error` (`unknown-tool`, `blocked`, `refused`, `failed`, `interrupted`), `durationMs`, `resultBytes`, `truncated`, `savedToFile` |
| `retry` | `provider`, `event`; `parentSpanId` is the model call it retried |
| `agent` | `role`, `status`, `durationMs`, `modelCalls`, `toolCalls` (one line when an agent run ends) |

- `usage.input` counts the whole prompt, cached part included: cache hit rate is `cachedInput / input`.
- `ttftMs`: from the start of the call (retries and their backoff included) to the first streamed text, reasoning or tool-call delta, measured in the Anthropic and OpenAI Responses (Codex) clients and, for plugin providers, at the first token the plugin reports (`stream.token()`, the Chat Completions client does it); `null` when nothing streamed (and for web search and Gemini chats). `decodeTps` is `usage.output / (durationMs - ttftMs)`.
- `cacheTtl`: `5m` when orca set Anthropic's ephemeral cache breakpoint, else `null` (the provider decides).
- `readOnly` is the tool's own parallel-safe check (the same one that lets calls run in parallel).

## jq

A write cut short (a full disk) can leave one line that is not JSON; `jq -R 'fromjson?'` skips it, as DuckDB's
`ignore_errors` does. The `-s` queries below assume none.

```bash
T=~/.orca/traces.jsonl
jq -s '[.[] | select(.kind=="model" and .ttftMs!=null)] | group_by(.model) | map({model: .[0].model, calls: length, ttftMs: (map(.ttftMs) | add / length | round)})' $T
jq -s '[.[] | select(.kind=="model" and .usage!=null)] | {hit: ((map(.usage.cachedInput // 0) | add) / (map(.usage.input) | add))}' $T
jq -c 'select(.kind=="model" and .purpose=="rolling-summary-repair") | {at, model, ok, stop, out: .usage.output}' $T
```

## DuckDB

```sql
create view t as select * from read_json_auto('~/.orca/traces.jsonl', sample_size = -1, ignore_errors = true);

-- TTFT per model (agent requests)
select model, count(*) calls, round(avg(ttftMs)) avg_ms, quantile_cont(ttftMs, 0.5) p50, quantile_cont(ttftMs, 0.9) p90, round(avg(decodeTps), 1) tok_s
from t where kind = 'model' and purpose = 'agent' and ttftMs is not null group by model order by calls desc;

-- cache hit rate and input tokens per call, by model and purpose
select model, purpose, count(*) calls, round(avg(usage.input)) input_per_call,
  round(sum(usage.cachedInput) / sum(usage.input), 3) cache_hit, sum(usage.cacheWriteInput) cache_written
from t where kind = 'model' and usage is not null group by all order by calls desc;

-- round trips per request: model calls (all purposes) and tool calls
select traceId, count(*) filter (kind = 'model') model_calls, count(*) filter (kind = 'tool') tool_calls,
  count(distinct agent) agents, min("at") started
from t where traceId is not null group by traceId order by started desc limit 20;

-- missed batches: an agent run's consecutive model calls whose batches both held only read-only tools
with calls as (
  select m.parentSpanId run, m.spanId, m."at", bool_and(x.readOnly) read_only
  from t m join t x on x.kind = 'tool' and x.parentSpanId = m.spanId
  where m.kind = 'model' and m.purpose = 'agent' group by all),
ordered as (select *, lag(read_only) over (partition by run order by "at") previous from calls)
select count(*) filter (read_only and previous) missed, count(*) batches from ordered;

-- compaction and summary cost
select purpose, count(*) calls, count(*) filter (not ok) failed, sum(usage.input) input, sum(usage.output) output,
  round(sum(durationMs) / 1000) duration_s
from t where kind = 'model' and purpose in ('compaction', 'rolling-summary', 'rolling-summary-repair') group by purpose;
```

A missed batch is two back-to-back model calls of one agent run that each asked only for read-only tools, the second
right after the first's results: they could have gone out as one batch. Whether the second depended on what the first
returned is not recorded, so the count is an upper bound.

## orca traces batching

`orca traces batching [--json]` prints, per model and in total, over successful `agent` model calls that asked for at
least one tool: `requests`, tool calls per request, the share with more than one tool call, `batches` (v2 calls only)
and `missed` / `missed rate` as defined above (the call and the agent run's call right before it both asked for tools,
and every tool line under each was `readOnly`). Tool calls per request counts v1 lines too; missed batches need v2.

The move keeps one copy of each migrated usage.jsonl in `~/.orca/backups/` (never removed; delete it by hand once you trust the migration).

Old lines: use `coalesce(conversation, project)` for the conversation and `coalesce(spanId, id, call)` for the id;
they have no trace, TTFT, tool names or read-only flag.

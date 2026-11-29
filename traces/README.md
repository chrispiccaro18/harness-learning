# traces

One JSON object per line, one line per API call:
`{ ts, ms, trace_id?, seq?, request_id?, env?, request, response?, error? }`.

- `trace_id` names the run the call belongs to (the trace file's name),
  `seq` is the call's place in it, and `request_id` is Anthropic's ID for the
  request, which is what support asks for. Lesson 07 added them, so older
  traces don't have them.
- `env` says what the run was: lesson 07's eval runs carry the case, design,
  run number and sweep, so a trace can be graded again with nothing else.

Where they live:

- `raw/`: everything, gitignored. Cheap and plentiful.
- `golden/`: copies of runs worth keeping, either good examples or interesting
  failures. Lesson 03 replays these so you can test harness code without
  calling the API, and lesson 07 re-grades and replays its eval runs
  (`desk-eval-*.jsonl`) to check that today's harness still sends exactly
  what they recorded.

A trace records what actually happened, so it outlives the code that wrote it.

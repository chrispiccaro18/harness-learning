# traces

One JSON object per line, one line per API call: `{ ts, ms, request, response?, error? }`.

- `raw/`: everything, gitignored. Cheap and plentiful.
- `golden/`: copies of runs worth keeping, either good examples or interesting
  failures. Lesson 03 replays these so you can test harness code without
  calling the API, and lesson 07 grades against them.

A trace records what actually happened, so it outlives the code that wrote it.

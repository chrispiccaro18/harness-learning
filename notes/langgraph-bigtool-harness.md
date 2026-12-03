# `langchain-ai/langgraph-bigtool`: Harness Notes

- **Repository:** [`langchain-ai/langgraph-bigtool`](https://github.com/langchain-ai/langgraph-bigtool) (Python, LangChain)
- **Pinned commit:** `b996f8369fb3c318f511759ce73b0e6681bdfd69` (`b996f83`, committed `2026-11-16`)
- **Read first-hand:** `2026-11-30`
- **Evidence kind:** *described* (outside, LangChain; from code: 304 LOC across 4 Python files + `FakeModel` unit tests; no benchmarks)

This content moved from `docs/sources.md` in walls step 5; it wasn't re-read.

- **Mechanism (`langgraph_bigtool/graph.py:16-22, 85-89, 99`):** Starts with a
  single `retrieve_tools` meta-tool over `BaseStore` (semantic or `Literal`
  category retrieval), appends retrieved IDs monotonically to
  `selected_tool_ids`, and calls `llm.bind_tools([retrieve_tools, *selected_tools])`
  every turn while registering all `tool_registry.values()` in `ToolNode`.
- **Read with care:** Mutating `tools` mid-conversation busts prompt caches
  (`05b`) and invalidates Anthropic thinking blocks; missing registry keys raise
  unhandled `KeyError`; within-batch duplicates are not deduped; `tools.py:74-78`
  constructs `ValueError(...)` without `raise`.

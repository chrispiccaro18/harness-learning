# `langchain-ai/langgraph-swarm-py`: Harness Notes

- **Repository:** [`langchain-ai/langgraph-swarm-py`](https://github.com/langchain-ai/langgraph-swarm-py) (Python, LangChain)
- **Pinned commit:** `8956b138bbb475b00c98d040176dbb8da667c612` (`8956b13`, committed `2026-10-29`)
- **Read first-hand:** `2026-11-30`
- **Evidence kind:** *described* (outside, LangChain; from code: ~180 non-docstring LOC across 3 Python files + 2 `FakeChatModel` happy-path tests)

This content moved from `docs/sources.md` in walls step 5; it wasn't re-read.

- **Mechanism (`langgraph_swarm/swarm.py:13-19, 163-166`, `handoff.py:73-96`):**
  Routes `START` to sticky `active_agent` in `SwarmState` and exposes zero-arg
  `create_handoff_tool` returning `Command(goto=agent_name, graph=Command.PARENT, update={"messages": [..., tool_message], "active_agent": agent_name})`
  over a single shared `messages` list (isolating per-agent history requires
  manual wrapper nodes, `README.md:184-241`).
- **Read with care:** Parallel tool calls alongside a handoff leave sibling
  `tool_call_id`s orphaned or collide on `active_agent`; no ping-pong/self-handoff
  guard beyond `recursion_limit`; `state.get("active_agent", default_active_agent)`
  returns `None` when `"active_agent": None` is explicitly in state (`swarm.py:164`).

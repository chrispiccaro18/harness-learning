// 02b, resumable: the same agent loop, plus sessions you can stop and pick back up.
//
//   ./run experiments/01-resume/b-loop.ts --seed 7 --max-turns 3   # new game, stops early
//   ./run experiments/01-resume/b-loop.ts --resume last            # pick up where it left off
//   ./run experiments/01-resume/b-loop.ts --resume <session_id>
//   ./run experiments/01-resume/b-loop.ts --list                   # every session and its status
//
// Ctrl+C partway through a game is a fine way to simulate a crash.
//
// Entry points (start / resume in session.ts) build a session. The loop only
// advances whatever transcript it's handed. The exit point (finish) records why
// it stopped. The loop has no idea whether the game is new or resumed.
import type Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "node:util";
import { pickSeed, type Game } from "./game.ts";
import { finish, listSessions, resume, start, type Session, type ToolCall } from "./session.ts";
import { appendTrace, cost, client, dim, MODEL, main, textOf, usageLine } from "./shared.ts";

const { values } = parseArgs({
  options: {
    seed: { type: "string" },
    max: { type: "string", default: "1000" },
    "max-turns": { type: "string", default: "20" },
    "no-parallel": { type: "boolean", default: false },
    resume: { type: "string" },
    list: { type: "boolean", default: false },
  },
});

const maxTurns = Number(values["max-turns"]);

const tools: Anthropic.Tool[] = [
  {
    name: "guess",
    description: "Guess the secret number. Returns 'higher', 'lower', or 'correct'.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { n: { type: "integer", description: "Your guess" } },
      required: ["n"],
      additionalProperties: false,
    },
  },
];

/** Run one tool call against a game. Replay on resume uses this same function. */
function execute(game: Game, call: ToolCall): Anthropic.ToolResultBlockParam {
  try {
    if (call.name !== "guess") throw new Error(`unknown tool: ${call.name}`);
    const { n } = call.input as { n: number };
    return { type: "tool_result", tool_use_id: call.id, content: game.guess(n) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { type: "tool_result", tool_use_id: call.id, content: message, is_error: true };
  }
}

// ── the loop ────────────────────────────────────────────────────────────────

type Outcome = { reason: string; turns: number; calls: Anthropic.Message[] };

async function runAgent(session: Session): Promise<Outcome> {
  const { messages, game } = session;
  const calls: Anthropic.Message[] = [];

  for (let turn = 1; turn <= maxTurns; turn++) {
    // What to do next depends only on how the transcript ends:
    //   a user message                   -> call the model
    //   tool calls nobody has answered   -> run them, then call the model
    //   an assistant reply asking nothing -> it's already finished
    // Tools run at the top of a turn, right before the call that records their
    // results. So a tool never runs unless a model call follows it.
    const last = messages.at(-1)!;
    if (last.role === "assistant") {
      const pending = Array.isArray(last.content) ? last.content.filter((b) => b.type === "tool_use") : [];
      if (pending.length === 0) return { reason: "end_turn", turns: turn - 1, calls };
      const results = pending.map((call) => execute(game, call));
      pending.forEach((call, i) => {
        const r = results[i]!;
        console.log(`  ${call.name}(${JSON.stringify(call.input)}) -> ${r.is_error ? "ERROR " : ""}${r.content as string}`);
      });
      messages.push({ role: "user", content: results });
    }

    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model: MODEL,
      max_tokens: 16000,
      tools,
      ...(values["no-parallel"] ? { tool_choice: { type: "auto", disable_parallel_tool_use: true } } : {}),
      messages: [...messages],
    };
    const started = Date.now();
    const response = await client.messages.create(request);
    const ms = Date.now() - started;
    appendTrace(session.config.trace_file, {
      ts: new Date().toISOString(),
      ms,
      env: { kind: session.config.kind, session_id: session.id },
      request,
      response,
    });
    calls.push(response);
    messages.push({ role: "assistant", content: response.content });

    const said = textOf(response);
    console.log(`turn ${session.priorTurns + turn}  ${usageLine(response, ms)}${said ? `\n  says: ${said.slice(0, 160)}` : ""}`);
    if (response.stop_reason !== "tool_use") return { reason: response.stop_reason ?? "unknown", turns: turn, calls };
  }
  return { reason: "max_turns", turns: maxTurns, calls };
}

// ── entry and exit ──────────────────────────────────────────────────────────

main(async () => {
  if (values.list) {
    const sessions = listSessions();
    if (sessions.length === 0) console.log("no sessions yet");
    for (const s of sessions) {
      const guesses = s.guesses === undefined ? "" : `  guesses=${s.guesses}`;
      console.log(`${s.id}  ${s.started}  seed=${s.seed} max=${s.max}  ${s.status}${guesses}`);
    }
    return;
  }

  if (values.resume && (values.seed || values.max !== "1000")) {
    console.warn(dim("--seed and --max are ignored with --resume: the session's saved config wins."));
  }
  let session: Session;
  try {
    session = values.resume ? resume(values.resume, execute) : start(pickSeed(values.seed), Number(values.max));
  } catch (err) {
    // Expected refusals: unknown id, finished session, environment diverged on replay.
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
    return;
  }

  const how = values.resume
    ? `resumed (replayed ${session.replayed} guesses from ${session.priorTurns} earlier turns)`
    : "new game";
  console.log(`${how}  session: ${session.id}`);
  console.log(dim(`model: ${MODEL}  seed: ${session.config.seed}  range: 1..${session.config.max}  trace: ${session.config.trace_file}\n`));

  const outcome = await runAgent(session);
  finish(session, outcome.reason);

  const total = outcome.calls.reduce((sum, m) => sum + (cost(m.usage, m.model) ?? 0), 0);
  console.log(`\nstopped: ${outcome.reason}`);
  console.log(`solved: ${session.game.solved}  guesses: ${session.game.guesses}  turns this run: ${outcome.turns}  cost this run: $${total.toFixed(5)}`);
  if (outcome.reason === "max_turns") {
    console.log(`resume with: ./run experiments/01-resume/b-loop.ts --resume ${session.id}`);
  }
});

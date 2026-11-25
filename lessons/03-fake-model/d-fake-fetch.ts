// 03d: fake one layer lower, at fetch, so the SDK and its tool runner are under test too.
//
//   ./run lessons/03-fake-model/d-fake-fetch.ts --record --seed 7            # real API, records raw HTTP
//   ./run lessons/03-fake-model/d-fake-fetch.ts --replay <http trace>         # the runner, fed recorded HTTP
//   ./run lessons/03-fake-model/d-fake-fetch.ts --replay <http trace> --no-thread
//
// a–c fake the `Model` function, so they test only your harness. The SDK never
// runs. Here the SDK client runs for real (the tool runner from lesson 02d, its
// threads, retries and serialization), and only the network is fake. This is
// how you'd check that an SDK upgrade or a runner setting changes what goes
// over the wire.
//
// It's a different trace format, one layer down: one record per HTTP exchange,
// holding the URL, the JSON body sent, and the raw body received.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createGame, pickSeed, task } from "./game.ts";
import { main, MODEL } from "../../kit/anthropic/client.ts";
import { newTraceFile } from "../../kit/anthropic/trace.ts";
import { firstDifference } from "../../kit/diff.ts";
import { dim } from "../../kit/term.ts";

const { values } = parseArgs({
  options: {
    record: { type: "boolean", default: false },
    replay: { type: "string" },
    seed: { type: "string" },
    "no-thread": { type: "boolean", default: false },
  },
});

type Env = { kind: string; seed: number; max: number };
type HttpRecord = { env: Env; method: string; path: string; body: unknown; status: number; response: string; contentType: string | null };

const pathOf = (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.pathname + url.search;
};
const bodyOf = (init?: RequestInit) => (typeof init?.body === "string" ? JSON.parse(init.body) : null);

/** Real fetch, with every exchange appended to `file`. */
function recordingFetch(file: string, env: Env): typeof fetch {
  return async (input, init) => {
    const res = await fetch(input, init);
    const record: HttpRecord = {
      env,
      method: init?.method ?? "GET",
      path: pathOf(input),
      body: bodyOf(init),
      status: res.status,
      response: await res.clone().text(),
      contentType: res.headers.get("content-type"),
    };
    appendFileSync(file, JSON.stringify(record) + "\n");
    return res;
  };
}

/** No network at all: answer each request with the next recorded response, if the request still matches. */
function replayingFetch(records: HttpRecord[]): typeof fetch {
  let i = 0;
  return async (input, init) => {
    const record = records[i];
    if (!record) throw new Error(`HTTP replay exhausted after ${records.length} exchanges`);
    const diff =
      firstDifference(record.path, pathOf(input), "path") ?? firstDifference(record.body, bodyOf(init), "body");
    if (diff) {
      // Not retryable, so the SDK passes it straight up instead of retrying.
      throw new Error(`HTTP replay diverged on exchange #${i + 1} at ${diff.path}\n  recorded: ${diff.recorded}\n  now:      ${diff.now}`);
    }
    i++;
    return new Response(record.response, {
      status: record.status,
      headers: { "content-type": record.contentType ?? "application/json" },
    });
  };
}

main(async () => {
  if (!values.record && !values.replay) {
    console.log("pick one: --record [--seed N]  or  --replay <http trace file>");
    process.exitCode = 1;
    return;
  }

  let env: Env = { kind: "guess-game", seed: pickSeed(values.seed), max: 1000 };
  let client: Anthropic;
  let file: string | undefined;
  if (values.replay) {
    const records = readFileSync(values.replay, "utf8").trim().split("\n").map((l) => JSON.parse(l) as HttpRecord);
    env = records[0]!.env;
    // A fake key: nothing reaches the network, and maxRetries 0 keeps a divergence from being retried.
    client = new Anthropic({ apiKey: "replay", fetch: replayingFetch(records), maxRetries: 0 });
  } else {
    file = newTraceFile("http");
    client = new Anthropic({ fetch: recordingFetch(file, env) });
  }

  const game = createGame(env.seed, env.max);
  const guess = betaZodTool({
    name: "guess",
    description: "Guess the secret number. Returns 'higher', 'lower', or 'correct'.",
    inputSchema: z.object({ n: z.number().int().describe("Your guess") }),
    run: async ({ n }) => game.guess(n),
  });

  console.log(`${values.replay ? "REPLAY (HTTP)" : "RECORD (HTTP)"}  seed: ${env.seed}  thread: ${!values["no-thread"]}`);
  const started = Date.now();
  const runner = client.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 16000,
    max_iterations: 20,
    tools: [guess],
    messages: [{ role: "user", content: task(env.max) }],
    ...(values["no-thread"] ? { thread: false as const } : {}),
  });

  let turns = 0;
  try {
    for await (const message of runner) {
      turns++;
      const calls = message.content.flatMap((b) => (b.type === "tool_use" ? [JSON.stringify(b.input)] : []));
      console.log(`turn ${turns}  ${calls.length ? `guess ${calls.join(", ")}` : "(done)"}`);
    }
  } catch (err) {
    const cause = err instanceof Anthropic.APIConnectionError && err.cause instanceof Error ? err.cause : err;
    console.error(`\n${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\nsolved: ${game.solved}  guesses: ${game.guesses}  turns: ${turns}  ${dim(`${Date.now() - started}ms`)}`);
  if (file) console.log(`replay it: ./run lessons/03-fake-model/d-fake-fetch.ts --replay ${file}`);
});

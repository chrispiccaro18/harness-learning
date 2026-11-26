// The harness's side of the guessing game: the tool the model sees, and how a
// call reaches the game. (game.ts is the environment and knows nothing about LLMs.)
import type Anthropic from "@anthropic-ai/sdk";
import type { Game } from "./game.ts";
import type { Execute } from "../../kit/anthropic/loop.ts";

export const GUESS_TOOLS: Anthropic.Tool[] = [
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

export const executeGuess =
  (game: Game): Execute =>
  (call) => {
    if (call.name !== "guess") throw new Error(`unknown tool: ${call.name}`);
    return game.guess((call.input as { n: number }).n);
  };

// origin: lessons/01-raw-calls/shared.ts@aa473b1
// users: field/customer-ops/compare-knowledge.ts, lessons/01-raw-calls/a-stateless.ts, field/customer-ops/orchestrator.ts
//
// The Anthropic client, the default model, and a main() that turns API errors
// into one readable line.
import Anthropic from "@anthropic-ai/sdk";

/** Every script reads MODEL and falls back to Haiku 5.5 (the user's choice for experiments). */
export const MODEL = process.env.MODEL ?? "claude-haiku-5-5";

/** Credentials come from the environment (`./run` loads .env). Nothing is sent until a request is made. */
export const client = new Anthropic();

/** Run a script's body and turn API errors into one readable line instead of a stack trace. */
export function main(fn: () => Promise<void>): void {
  fn().catch((err: unknown) => {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("401: no valid credentials. Copy .env.example to .env and set ANTHROPIC_API_KEY.");
    } else if (err instanceof Anthropic.APIError) {
      console.error(`API error ${err.status ?? ""}: ${err.message}`);
    } else if (err instanceof Error && !process.env.ANTHROPIC_API_KEY) {
      // The SDK refuses to send anything when it finds no credentials at all.
      console.error(`${err.message}\n\nCredentials: copy .env.example to .env and set ANTHROPIC_API_KEY.`);
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  });
}

// An example domain: a few of a team's notes, and a tool to look them up.
//
// Replace this with your own domain, or move it to envs/<your-domain>/ once a
// second agent needs it. It follows what lesson 04 measured
// (docs/guides/tool-design.md):
//   - strict, with every field required and the optional ones nullable (04e)
//   - a description that says when to use the tool and what the input looks like
//   - errors that say what went wrong and what to try instead (04b)
//   - a result that's compact text with the answer first (04d)
import type Anthropic from "@anthropic-ai/sdk";
import type { Execute } from "../../../kit/anthropic/loop.ts";

export const SYSTEM = "You answer questions about how the team works. Use your tools, and say so when the notes don't cover something.";

const NOTES: Record<string, string> = {
  "opening hours": "Weekdays 9:00–17:00, closed on public holidays.",
  "refund policy": "Full refund within 30 days, store credit after that.",
  "support email": "help@example.com",
};

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "lookup_note",
    description:
      'Look up one of the team\'s notes by its topic, such as "refund policy". ' +
      "Use this before answering any question about how the team works.",
    input_schema: {
      type: "object",
      properties: {
        topic: { type: "string", description: 'The note\'s topic, such as "opening hours".' },
        max_chars: { anyOf: [{ type: "integer" }, { type: "null" }], description: "Cut the note to this many characters, or null for all of it." },
      },
      required: ["topic", "max_chars"],
      additionalProperties: false,
    },
    strict: true,
  },
];

export const execute: Execute = (call) => {
  if (call.name !== "lookup_note") throw new Error(`Unknown tool ${call.name}. Tools: ${TOOLS.map((t) => t.name).join(", ")}.`);
  const { topic, max_chars } = call.input as { topic: string; max_chars: number | null };
  const note = NOTES[topic.trim().toLowerCase()];
  if (note === undefined) throw new Error(`No note about "${topic}". Topics: ${Object.keys(NOTES).join(", ")}.`);
  return max_chars === null ? note : note.slice(0, max_chars);
};

// Notes on failed runs: the raw material of error analysis (d-read-failures.ts).
//
// Husain and Shankar's method: read failing traces, and write one free-form
// note on the first thing that went wrong in each (open coding). After 30 or
// so, group the notes into categories (axial coding) and count them. Only
// then write graders, for the categories that matter.
//
// A note is a person's judgment, so it's the most durable thing an eval
// produces. They're kept in evals/desk-notes.jsonl, committed, with enough
// of the run copied in (the case, the answer, what was expected) to make
// sense after the trace itself is gone: traces/raw/ is disposable.
//
// To group notes, start one with a tag and a colon: "wording: searched only
// for 'timeout'". noteSummary counts them by tag. Untagged notes are fine
// while you're still reading.
import { fileURLToPath } from "node:url";
import { appendJsonl, readJsonl } from "../../kit/jsonl.ts";

export const NOTES_FILE = fileURLToPath(new URL("../../evals/desk-notes.jsonl", import.meta.url));

export type Note = {
  ts: string;
  /** The run's trace_id: which run this is about. */
  trace_id: string;
  sweep: string;
  case: string;
  design: string;
  model: string;
  expected: string;
  got: string;
  note: string;
  /** Who wrote it. Husain's 2026 update: annotate at least 30 yourself before a model helps. */
  by: "human" | "model";
};

export function loadNotes(file = NOTES_FILE): Note[] {
  try {
    return readJsonl<Note>(file);
  } catch {
    return [];
  }
}

export const addNote = (note: Note, file = NOTES_FILE) => appendJsonl(file, note);

/** The tag at the start of a note ("wording: …" → "wording"), or "(untagged)". */
export const tagOf = (note: string) => note.match(/^\s*([a-z][\w-]*(?: [\w-]+){0,2}):\s/i)?.[1]?.toLowerCase() ?? "(untagged)";

/** Notes counted by tag, most common first, with the cases each tag turned up in. */
export function noteSummary(notes: Note[]) {
  const byTag = new Map<string, Note[]>();
  for (const n of notes) byTag.set(tagOf(n.note), [...(byTag.get(tagOf(n.note)) ?? []), n]);
  return [...byTag]
    .map(([tag, ns]) => ({ tag, notes: ns.length, cases: [...new Set(ns.map((n) => n.case))].join(", ") }))
    .sort((a, b) => b.notes - a.notes || a.tag.localeCompare(b.tag));
}

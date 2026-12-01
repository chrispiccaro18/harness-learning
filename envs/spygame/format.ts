// Player-visible observation formatters (compact vs. detailed) and
// omniscient TurnEvent formatter for real-time Monitor agents.
//
// No SDK imports: pure string formatting.
import type { TurnEvent } from "./events.ts";
import type { FightView, GameObservation, HandCardView, TokenSpec } from "./protocol.ts";

export type ObservationStyle = "compact" | "detailed";

function fmtTokens(tokens: TokenSpec[]): string {
  if (tokens.length === 0) return "-";
  return tokens.map((t) => `${t.type}:${t.value}`).join(",");
}

function fmtCardCompact(c: HandCardView): string {
  const flag = c.affordable ? "ok" : "no-E";
  return `#${c.uid} ${c.id} (${c.top_energy}E ${flag}) play=[${fmtTokens(c.play)}] q=[${fmtTokens(c.queue)}]`;
}

function fmtCardDetailed(c: HandCardView): string {
  return [
    `- Card uid=${c.uid} (${c.id})`,
    `  cost: ${c.top_energy} energy (${c.affordable ? "affordable" : "NOT affordable right now"})`,
    `  play effect: ${fmtTokens(c.play)}`,
    `  discard-to-queue effect: ${fmtTokens(c.queue)}`,
  ].join("\n");
}

function fmtFight(f: FightView, style: ObservationStyle): string {
  const prog = f.progress_pool ? `${f.progress_pool.count}/${f.progress_pool.max}` : "?";
  const thr = f.threat_pool ? `${f.threat_pool.count}/${f.threat_pool.max}` : "?";
  const hack = f.hack ? `${f.hack.count}/${f.hack.max}` : "?";
  const sr = f.security ? `${f.security.count}/${f.security.max}` : "?";

  if (style === "compact") {
    const header = `FIGHT T${f.turn} E=${f.energy} Prog=${prog} Thr=${thr} Hack=${hack} SR=${sr} Q=${f.queue_depth}`;
    const hand = f.hand.length > 0 ? f.hand.map(fmtCardCompact).join("\n") : "(hand empty)";
    return `${header}\nHand:\n${hand}`;
  }

  return [
    `Screen: FIGHT (Turn ${f.turn})`,
    `Energy available: ${f.energy}`,
    `Progress pool: ${prog} -> fills Hack tracker (${hack}, fill to WIN)`,
    `Threat pool: ${thr} -> fills Security Response (${sr}, fill to LOSE)`,
    `End-turn queue depth: ${f.queue_depth} (1 entry pops on End Turn)`,
    f.coach_blocking ? `Notice: tutorial coach overlay is blocking an action.` : null,
    `Hand (${f.hand.length} cards):`,
    f.hand.length > 0 ? f.hand.map(fmtCardDetailed).join("\n") : "  (no cards in hand)",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Format player-visible state for Surface A (structured) or as optional HUD
 * accompaniment on Surface B. Never includes hidden engine internals.
 */
export function formatObservation(obs: GameObservation, style: ObservationStyle = "compact"): string {
  const parts: string[] = [];

  if (obs.run_result) {
    parts.push(`RUN RESULT: ${obs.run_result}`);
  }

  if (obs.fight) {
    parts.push(fmtFight(obs.fight, style));
  } else if (obs.map) {
    const m = obs.map;
    if (style === "compact") {
      const nodes = m.nodes.map((n) => `id=${n.id}(r${n.row}c${n.col}:${n.kind})`).join(" ");
      parts.push(`MAP deck=${m.deck_size} relics=${m.relics} SR=${m.security_response} | moves: ${nodes || "none"}`);
    } else {
      parts.push(
        `Screen: MAP\nDeck size: ${m.deck_size}, Relics: ${m.relics}, Security Response: ${m.security_response}\nAvailable nodes:\n` +
          (m.nodes.map((n) => `- node_id=${n.id}: row ${n.row}, col ${n.col}, kind=${n.kind}`).join("\n") || "  (none)"),
      );
    }
  } else {
    parts.push(`Screen: ${obs.screen}${obs.quiet ? "" : " (settling)"}`);
  }

  if (obs.options.length > 0) {
    const opts = obs.options
      .map((o) => `${o.id}${o.index !== undefined ? `[${o.index}]` : ""}${o.label ? ` (${o.label})` : ""}`)
      .join(", ");
    parts.push(`Options: ${opts}`);
  }

  return parts.join("\n");
}

/**
 * Format a full omniscient TurnEvent for a Monitor agent: combines what the
 * player expected/thought, the action taken, the exact ground-truth before/after
 * board state, and engine snapshot/oracle diagnostics.
 */
export function formatEventForMonitor(event: TurnEvent): string {
  const lines = [
    `=== TurnEvent #${event.seq} (seed=${event.seed}, surface=${event.surface}, turn=${event.turn}) ===`,
    `Action: ${JSON.stringify(event.action)} -> ok=${event.ok}${event.error ? ` error=${event.error}` : ""}`,
  ];
  if (event.player_intent) lines.push(`Player stated expectation: ${event.player_intent}`);
  if (event.player_surprise) lines.push(`Player reported surprise: ${event.player_surprise}`);
  if (event.what_happened_reason !== undefined) {
    lines.push(`Player called what_happened: ${event.what_happened_reason || "(no reason)"}`);
  }
  if (event.motion_cue) lines.push(`Motion cue shown to player: ${event.motion_cue}`);
  if (event.player_thinking) lines.push(`Player thinking excerpt: ${event.player_thinking.slice(0, 400)}`);
  lines.push(`--- PRE-STATE (ground truth) ---\n${formatObservation(event.pre_state, "compact")}`);
  lines.push(`--- POST-STATE (ground truth) ---\n${formatObservation(event.post_state, "compact")}`);
  if (event.snapshot) {
    lines.push(
      `--- SNAPSHOT ---\nframe=${event.snapshot.frame} state=${event.snapshot.state} ` +
        `oracle=${event.snapshot.oracle_finding ? `${event.snapshot.oracle_finding.kind}: ${event.snapshot.oracle_finding.detail}` : "clean"} ` +
        `queues=${event.snapshot.queues || "empty"}`,
    );
  }
  return lines.join("\n");
}

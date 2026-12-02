# Player Guide: Hacking Sim (v0.0.2, seed 42)

## 1. Setting & Goal

You are a hacker taking jobs from an unseen "Handler" over a comms channel. Clients want networks "blinded." Each job is a hack: you fill a progress pool to break through a network layer. The first map is **The Perimeter**, which has three layers between you and a Core, with a Boss at the far right.

- **Hack goal:** fill the progress pool the required number of times (the tutorial hacks needed 2 fills).
- **Lose condition:** the **Security Response** meter goes from 0 to 10 and you are kicked off ("GAME OVER, MAN!"). Each time a full THREAT pool completes, the meter ticks up by 1. I reached 1/10 by the end of the tutorial.
- **Campaign:** a node map of Target, Exploit, Mystery, Rest Site, Soft Target, Hard Target, and Boss nodes. I did not play any campaign nodes; I only saw the map.

## 2. Controls & Interactions

- **Advance dialogue:** left-click anywhere on the speech box. Typing text completes on click.
- **Choice buttons:** click the button (e.g., "Play Tutorial", "Skip", "Move On", "Try Again").
- **Play a card (spend energy, add progress to pool):** drag a card from hand **to the LEFT** and release in the dashed PLAY zone (upper left).
- **Queue a card (gain energy, store in queue):** drag a card **to the RIGHT** and release in the QUEUE panel (right side). Drops that land just outside the panel snap the card back.
- **End turn:** click the END TURN button (bottom right).
- **Dismiss tips:** click "Got it" on the tip box. Some tips stayed visible after clicking elsewhere, so I used the button itself.
- **Menu / Options:** top right. I never opened them.

## 3. Rules & Mechanics Learned

- **PROGRESS (green diamond):** the currency of hacking. Cards carry progress icons. Playing a card places those icons on the board, and they flow into the pool on END TURN.
- **Pool / hack progress:** the pool is the set of slots on the network. When the pool fills, the sentry counter ticks (e.g., 0/2 → 1/2). The hack ends when the required count is reached.
- **ENERGY:** shown in the centre circle.
  - Most cards cost energy to PLAY: one energy per empty slot shown on the card.
  - Queuing a card gives energy.
  - Unspent energy is BANKED between turns.
- **QUEUE:** a FIFO stack of up to 5 rows.
  - END TURN releases only the TOP row, and the remaining rows move up.
  - When the queue is full (5/5), it shows DRAIN PENDING, and END TURN releases every row at once and spends all banked energy.
- **THREAT (red triangle):** EYE countermeasures. Threats are dealt into your hand and cards, and they clog your PLAY slots. END TURN sends threats to the EYE's own pool. A full threat pool increments Security Response.
- **Turn structure:** end turn → top queue row resolves → countermeasures deploy → next hand is drawn.
- **Hand refills** each turn (4 cards in the later hacks).

## 4. Surprises, Friction & Open Questions

- **Energy starvation early on:** I started at 0 energy after the first hack, which made the first cards unplayable until I queued something.
- **Drop zone is precise:** many drags snapped back even when they looked inside the panel. Drops at roughly (1120, 420–560) in the queue panel worked; others did not. I never confirmed the exact hitbox.
- **Cost display is unclear:** "ENERGY (INSUFFICIENT)" showed up for cards I expected to cost 1, and some cards with threat icons seemed to cost more than their empty slots. I could not confirm the exact cost formula.
- **Queue not accepting cards:** once the queue had 4 rows, a fifth card would not drop. The queue only filled after I queued the card in hand at a higher drop point (y ≈ 420). Later, a queue at 3/5 also refused a drop.
- **END TURN greyed out** when the tutorial wanted the queue completed. I was unsure what it was waiting for until I queued more.
- **Pool vs. "ON THE BOARD" progress:** progress tokens sit on the board after playing, but the hack counter only advances after END TURN. The distinction between board progress and pool slots was not obvious.
- **Threat pool mechanics:** threats decreased the usable space in cards and created "Deploying Countermeasures" phases. I did not understand whether threats can be removed other than by END TURN.
- **Mystery nodes, Rest Sites, Exploits, and what "Try Again" resets:** unexplored.
- **Tutorial loops:** the handler offered "Try Again" after the first hack. I chose "Move On" each time, so I never learned what a failed attempt looks like.

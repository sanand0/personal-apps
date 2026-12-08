export const cardKey = (card) => `${card.id}/${card.rev}`;
export const eventKey = (event) => cardKey(event.snapshot);
export const empty = () => ({ cards: [], events: [], pending: [], cursor: 0, device: crypto.randomUUID() });

export function project(state) {
  const events = [...state.events, ...state.pending];
  const undone = new Set(events.filter((event) => event.op === 'undo' && !event.orphaned).map((event) => event.target));
  const byCard = new Map();
  let undo;
  for (const [position, event] of events.entries()) {
    if (event.op === 'undo' || undone.has(event.id)) continue;
    if (event.device === state.device) undo = event;
    const key = eventKey(event);
    const entry = byCard.get(key) ?? { snapshot: event.snapshot, choices: [], comments: [] };
    byCard.set(key, entry);
    entry.position = position;
    if (event.op === 'skip') entry.skipped = position;
    if (event.op === 'archive' || event.op === 'unarchive') entry.archived = event.op === 'archive';
    if (event.op === 'vote' || event.op === 'undecide' || event.op === 'comment') {
      const field = event.op === 'comment' ? 'comments' : 'choices';
      entry[field] = entry[field].filter((other) => other.device !== event.device
        && (!other.seq || other.seq > event.seen));
      entry[field].push(event);
    }
  }
  for (const entry of byCard.values()) entry.votes = entry.choices.filter((event) => event.op === 'vote');
  const cards = state.cards.map((card, order) => ({
    card, order: byCard.get(cardKey(card))?.skipped ?? order - state.cards.length,
  })).sort((left, right) => left.order - right.order).map(({ card }) => card);
  return { cards, byCard, undo };
}

// Keep the current card as an anchor when the Pending filter excludes it.
export function browse(cards, byCard, key, pending) {
  const eligible = (card) => {
    const entry = byCard.get(cardKey(card));
    return !entry?.archived && (!pending || !entry?.votes.length);
  };
  const index = cards.findIndex((card) => cardKey(card) === key);
  const next = cards.slice(index + 1).find(eligible);
  const previous = index < 0 ? undefined : cards.slice(0, index).findLast(eligible);
  const current = cards[index];
  return { active: current && !byCard.get(key)?.archived ? current : next ?? previous, previous, next };
}

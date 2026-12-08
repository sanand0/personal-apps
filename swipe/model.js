export const cardKey = (card) => `${card.id}/${card.rev}`;
export const eventKey = (event) => cardKey(event.snapshot);
export const empty = () => ({ cards: [], events: [], pending: [], cursor: 0, device: crypto.randomUUID() });

export function project(state) {
  const events = [...state.events, ...state.pending];
  const undone = new Set(events.filter((event) => event.op === 'undo').map((event) => event.target));
  const byCard = new Map();
  let undo;
  for (const [position, event] of events.entries()) {
    if (event.op === 'undo' || undone.has(event.id)) continue;
    if (event.device === state.device) undo = event;
    const key = eventKey(event);
    const entry = byCard.get(key) ?? { snapshot: event.snapshot, votes: [], comments: [] };
    byCard.set(key, entry);
    entry.position = position;
    if (event.op === 'skip') entry.skipped = position;
    if (event.op === 'vote' || event.op === 'comment') {
      const field = event.op === 'vote' ? 'votes' : 'comments';
      entry[field] = entry[field].filter((other) => other.device !== event.device
        && (!other.seq || other.seq > event.seen));
      entry[field].push(event);
    }
  }
  const queue = state.cards.filter((card) => !byCard.get(cardKey(card))?.votes.length)
    .map((card, order) => ({ card, order: byCard.get(cardKey(card))?.skipped ?? order - state.cards.length }))
    .sort((left, right) => left.order - right.order)
    .map(({ card }) => card);
  return { queue, byCard, undo };
}

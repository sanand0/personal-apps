// A decision is its question and options. Editing context, sources or media keeps earlier answers.
export const cardKey = (card) => JSON.stringify([card.id, card.question, card.a, card.b]);
export const eventKey = (event) => cardKey(event.snapshot);
export const empty = () => ({ cards: [], events: [], pending: [], cursor: 0, device: crypto.randomUUID() });
export const HOUR = 3600e3;

const latest = (events) => events.reduce((last, event) => (!last || event.at >= last.at ? event : last), undefined);

// Every event stays in the journal. The view follows the most recent action by its time, across devices.
export function project(state) {
  const events = [...state.events, ...state.pending];
  const undone = new Set(events.filter((event) => event.op === 'undo' && !event.orphaned).map((event) => event.target));
  const byCard = new Map();
  let undo;
  for (const event of events) {
    if (event.op === 'undo' || undone.has(event.id)) continue;
    if (event.device === state.device) undo = event;
    const key = eventKey(event);
    const entry = byCard.get(key) ?? { snapshot: event.snapshot, choices: [], comments: [], flags: [], touched: 0 };
    byCard.set(key, entry);
    const timed = { ...event, at: Date.parse(event.time) || 0 };
    const field = { vote: 'choices', undecide: 'choices', comment: 'comments', flag: 'flags', unflag: 'flags' }[event.op];
    if (!field) continue;
    entry[field].push(timed);
    entry.touched = Math.max(entry.touched, timed.at);
  }
  for (const entry of byCard.values()) {
    for (const field of ['choices', 'comments', 'flags']) entry[field].sort((a, b) => a.at - b.at);
    const choice = latest(entry.choices);
    entry.vote = choice?.op === 'vote' ? choice : undefined;
    entry.option = entry.vote?.option;
    entry.comment = latest(entry.comments)?.comment ?? '';
    entry.flagged = latest(entry.flags)?.op === 'flag';
  }
  return { byCard, undo };
}

export const FILTERS = {
  all: () => true,
  pending: (entry) => !entry?.option,
  recent: (entry, now) => !!entry?.vote && now - entry.vote.at < HOUR,
  flagged: (entry) => !!entry?.flagged,
};

// The current card stays put as an anchor when the filter no longer includes it.
export function browse(cards, matches, key) {
  const index = cards.findIndex((card) => cardKey(card) === key);
  const active = index < 0 ? cards.find(matches) : cards[index];
  const at = cards.indexOf(active);
  return {
    active, index: at,
    previous: at < 0 ? undefined : cards.slice(0, at).findLast(matches),
    next: at < 0 ? undefined : cards.slice(at + 1).find(matches),
  };
}

// The first undecided card after this one, wrapping around the deck.
export function nextPending(cards, byCard, index) {
  const order = [...cards.slice(index + 1), ...cards.slice(0, Math.max(index, 0))];
  return order.find((card) => FILTERS.pending(byCard.get(cardKey(card))));
}

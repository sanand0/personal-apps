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
    const entry = byCard.get(key) ?? { snapshot: event.snapshot, choices: [], comments: [], touched: 0 };
    byCard.set(key, entry);
    const timed = { ...event, at: Date.parse(event.time) || 0 };
    // Vote, skip and undecide share one timeline: the latest says whether a card is decided, set aside or pending.
    // Older flag and unflag events stay in the journal but no longer show: skip replaced them.
    const field = { vote: 'choices', skip: 'choices', undecide: 'choices', comment: 'comments' }[event.op];
    if (!field) continue;
    entry[field].push(timed);
    entry.touched = Math.max(entry.touched, timed.at);
  }
  for (const entry of byCard.values()) {
    for (const field of ['choices', 'comments']) entry[field].sort((a, b) => a.at - b.at);
    const choice = latest(entry.choices);
    entry.vote = choice?.op === 'vote' ? choice : undefined;
    entry.option = entry.vote?.option;
    entry.skipped = choice?.op === 'skip';
    entry.resolved = entry.vote ?? (entry.skipped ? choice : undefined);
    entry.comment = latest(entry.comments)?.comment ?? '';
  }
  return { byCard, undo };
}

// The AI's hidden guess is scored against your first vote: once the guess shows, a later vote isn't independent.
// The vote's own snapshot holds the guess that was in the deck when you chose. Skips aren't scored.
export function scored(entry) {
  const first = entry?.choices.find((event) => event.op === 'vote');
  const guess = first?.snapshot.prediction;
  return guess && { ...guess, chose: first.option, hit: guess.option === first.option };
}

// Hits against what the guesses expected: fewer hits than expected means overconfident.
export function accuracy(entries) {
  const scores = entries.map(scored).filter(Boolean);
  return { count: scores.length, hits: scores.filter((score) => score.hit).length,
    expected: scores.reduce((sum, score) => sum + score.confidence, 0) };
}

export const FILTERS = {
  all: () => true,
  pending: (entry) => !entry?.resolved,
  recent: (entry, now) => !!entry?.resolved && now - entry.resolved.at < HOUR,
};

// The current card stays while it matches the filter, or as an anchor right after you act on it, so a choice
// doesn't whisk it away. Otherwise the next matching card (wrapping) replaces it; with no match, nothing does.
export function browse(cards, matches, key, anchored = false) {
  const index = cards.findIndex((card) => cardKey(card) === key);
  const from = Math.max(index, 0);
  const active = index >= 0 && (anchored || matches(cards[index])) ? cards[index]
    : [...cards.slice(from), ...cards.slice(0, from)].find(matches);
  const at = cards.indexOf(active);
  return {
    active, index: at,
    previous: at < 0 ? undefined : cards.slice(0, at).findLast(matches),
    next: at < 0 ? undefined : cards.slice(at + 1).find(matches),
  };
}

// The first pending card after this one, wrapping around the deck.
export function nextPending(cards, byCard, index) {
  const order = [...cards.slice(index + 1), ...cards.slice(0, Math.max(index, 0))];
  return order.find((card) => FILTERS.pending(byCard.get(cardKey(card))));
}

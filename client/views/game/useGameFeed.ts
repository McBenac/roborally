// Whether a page's game is here. The `games` feed sends every open and running game and the
// last ten to finish; one that finished before those is asked for by id, through `game`, and
// only once the feed came in without it.
import { useState } from 'react';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { Games } from '../../../collections/games.ts';

/**
 * `loading` while a feed that could still send the game is in flight; `missing` for an id
 * that named no game at any moment of this visit, which is the page's 404; `gone` for a
 * game that was here and is not now, which is a removed game.
 */
export type GameFeed = 'loading' | 'found' | 'missing' | 'gone';

export function useGameFeed(gameId: string | undefined): GameFeed {
  const newestLoading = useSubscribe('games')();
  // The id alone, so a turn's writes to the game do not re-run it.
  const found = useTracker(
    () => Boolean(gameId && Games.findOne(gameId, { fields: { _id: 1 } })),
    [gameId]
  );
  // Each holds the id it is true for, so another game on the same page starts clean.
  const [seenId, setSeenId] = useState<string>();
  // Kept once asked for: the game it brings is `found`, and dropping the feed would lose it.
  const [byIdFor, setByIdFor] = useState<string>();
  if (gameId && found && seenId !== gameId) setSeenId(gameId);
  if (gameId && !found && !newestLoading && byIdFor !== gameId) setByIdFor(gameId);
  const byId = gameId !== undefined && byIdFor === gameId;
  const byIdLoading = useSubscribe(byId ? 'game' : undefined, gameId)();

  if (!gameId) return 'missing';
  if (found) return 'found';
  if (newestLoading || !byId || byIdLoading) return 'loading';
  return seenId === gameId ? 'gone' : 'missing';
}

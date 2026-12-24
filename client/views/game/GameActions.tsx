// The lobby's action panel: who made the game, and the join / start / leave / cancel
// buttons. Replaces the `gamePageActions` template, whose `onCreated` autorun also owned
// the redirect off a cancelled lobby — see the effect below. Its other redirect, to the
// board once the game starts, is the route's (LobbyPage) and is not repeated here; nor is
// an id that names no game, which is the page's 404.
import { useEffect, useRef } from 'react';
import type { MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { cancelGame, joinGame, leaveGame, startGame } from '../../../both/methods/games.ts';
import { Games } from '../../../collections/games.ts';
import {
  JOIN_REQUEST_STATUS,
  JoinRequests,
  joinRequestId,
} from '../../../collections/joinRequests.ts';
import { Players } from '../../../collections/players.ts';
import { modalAlert, modalConfirm } from '../../helper/modalDialogs.ts';
import { paths } from '../routes.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { UserName } from '../users/UserName.tsx';
import { useGameFeed } from './useGameFeed.ts';

const BTN =
  'inline-flex items-center justify-center rounded-control px-4 font-semibold no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const BTN_LG = `${BTN} h-12 w-full text-base`;
const BTN_MD = `${BTN} h-10 text-sm max-md:h-11`;
const PRIMARY =
  'bg-brand text-white hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)] hover:text-white';
const PRIMARY_OFF = 'cursor-not-allowed border-0 bg-brand text-white opacity-45';
const DANGER =
  'bg-danger text-white hover:bg-[color-mix(in_srgb,var(--color-danger)_88%,white)] hover:text-white';
const GHOST = 'border border-white/22 text-white hover:border-white/40 hover:bg-raised';

export function GameActions() {
  const gameId = useRouteParam('_id');
  const navigate = useNavigate();
  const feed = useGameFeed(gameId);
  useSubscribe(gameId ? 'players' : undefined, gameId);
  // The page's own subscription, for its loading flag: the reader's row comes with it.
  const requestsLoading = useSubscribe(gameId ? 'joinRequests' : undefined, gameId)();

  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const userId = useTracker(() => Meteor.userId());
  const inGame = useTracker(
    () => Boolean(gameId && userId && Players.findOne({ gameId, userId })),
    [gameId, userId]
  );
  // Unfiltered on purpose, as the helpers this replaces were: one game's players are what
  // the `players` publication sends, so the local collection is that game's seats.
  const playerCnt = useTracker(() => Players.find().count());
  // The owner removed this reader, who may not sit down again.
  const removed = useTracker(() => {
    if (!gameId || !userId) return false;
    const _id = joinRequestId(gameId, userId);
    return Boolean(JoinRequests.findOne({ _id, status: JOIN_REQUEST_STATUS.DISMISSED }));
  }, [gameId, userId]);

  // The `gamePageActions.onCreated` autorun. `gone` is its latch, kept by the feed: only a
  // game that was here and is in neither feed now reads as a cancelled one. `redirected` is
  // its `computation.stop()`, so a re-render inside the same navigation cannot fire twice.
  const redirected = useRef(false);
  useEffect(() => {
    if (feed !== 'gone' || redirected.current) return;
    redirected.current = true;
    navigate(paths.gameList());
    modalAlert('The game was canceled.');
  }, [feed, navigate]);

  if (!game) return null;

  const ownGame = game.userId === userId;
  // One action per role: the owner cancels, anyone else seated leaves, a stranger joins.
  // Join hides for the same reasons `joinGame` refuses — a started game, a reader the owner
  // removed, and a board with no seat left — so the panel never offers a click the server
  // answers with a 403. Until the join requests are in, a removed reader cannot be told apart.
  const stranger = !inGame && !removed && !requestsLoading && !game.started;
  const canJoin = stranger && playerCnt < game.max_player;
  // A full lobby says so, in the words of the board's own join box; a removed reader is told
  // nothing.
  const noSeat = stranger && playerCnt >= game.max_player;

  const act = (run: () => Promise<unknown>) => (event: MouseEvent) => {
    event.preventDefault();
    run().catch((error) => modalAlert(error.reason));
  };

  const onCancel = async (event: MouseEvent) => {
    event.preventDefault();
    if (!(await modalConfirm('Remove this game?'))) return;
    // Off the page first, then the round trip. The effect above alerts "The game was
    // canceled." when the game disappears from under the reader, and awaiting the method
    // here would let the removal arrive while this page is still mounted — so the owner who
    // asked for it would get that alert too. A rejection still surfaces: <Modal> belongs to
    // the layout, not to this component.
    navigate(paths.gameList());
    cancelGame({ gameId: game._id }).catch((error) => modalAlert(error.reason));
  };

  return (
    <>
      {/* The name on top, the label under it, on screen only: in the markup the label comes
          first, so the heading still reads "Game owner <name>". */}
      <h2 className="mt-0 mb-0 flex flex-col-reverse">
        <span className="mt-1 block text-xs font-semibold tracking-[.08em] text-muted uppercase">
          Game owner
        </span>
        <UserName className="block text-lg" userId={game.userId} name={game.author} />
      </h2>
      <hr className="star-well mt-3 mb-7" />
      <div className="space-y-3">
        {canJoin && (
          <a
            className={`${BTN_LG} ${PRIMARY}`}
            href="#"
            onClick={act(() => joinGame({ gameId: game._id }))}
          >
            Join game
          </a>
        )}
        {noSeat && (
          <button type="button" className={`${BTN_LG} ${PRIMARY_OFF}`} disabled>
            Waiting for seat
          </button>
        )}
        {playerCnt >= 1 && ownGame && (
          // `start` is contract: the browser journey clicks `a.start`.
          <a
            className={`${BTN_LG} ${PRIMARY} start`}
            href="#"
            onClick={act(() => startGame({ gameId: game._id }))}
          >
            Start game
          </a>
        )}
      </div>
      <div className="mt-4 flex justify-center gap-3">
        {ownGame ? (
          // Never Leave as well: the game keeps its owner's name, so walking out of one's
          // own game is not an action that means anything.
          <a className={`${BTN_MD} ${DANGER}`} href="#" onClick={onCancel}>
            Cancel game
          </a>
        ) : (
          inGame && (
            <a
              className={`${BTN_MD} ${GHOST}`}
              href="#"
              onClick={act(() => leaveGame({ gameId: game._id }))}
            >
              Give up seat
            </a>
          )
        )}
      </div>
    </>
  );
}

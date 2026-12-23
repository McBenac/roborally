// The onlooker's way into a started game, on the card panel where a seated player's own row
// would be: a raised box with an eyebrow and one button — ask, wait, withdraw or give the
// seat up. Nothing at all when there is nothing to ask for.
import { useState } from 'react';
import { useFind, useTracker } from 'meteor/react-meteor-data';
import { BoardBox } from '../../../both/board_box.ts';
import { GameState } from '../../../both/gamestate.ts';
import { cancelJoinRequest, requestJoin } from '../../../both/methods/games.ts';
import { freeSeats, openSeats, seatLimit } from '../../../both/seats.ts';
import type { Game } from '../../../collections/games.ts';
import { JoinRequests } from '../../../collections/joinRequests.ts';
import type { JoinRequestDoc } from '../../../collections/joinRequests.ts';
import { Players } from '../../../collections/players.ts';
import type { Player } from '../../../collections/players.ts';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { guestJoinState } from '../../lib/joinRequest.ts';
import type { GuestJoinState } from '../../lib/joinRequest.ts';

const BOX = 'flex flex-col items-center gap-3 rounded-control border border-line bg-raised p-4';
const EYEBROW = 'text-xs leading-none font-semibold tracking-[.08em] text-muted uppercase';
const EYEBROW_APPROVED = 'text-xs leading-none font-semibold tracking-[.08em] text-teal uppercase';
const BTN =
  'inline-flex items-center justify-center rounded-control px-4 font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const ASK_SIZE = 'h-12 w-full text-base';
const GHOST_SIZE = 'h-10 text-sm max-md:h-11';
const PRIMARY =
  'cursor-pointer border-0 bg-brand text-white hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)]';
const PRIMARY_OFF = 'cursor-not-allowed border-0 bg-brand text-white opacity-45';
const GHOST =
  'cursor-pointer border border-white/22 bg-transparent text-white hover:border-white/40 hover:bg-raised';
const GHOST_OFF = 'cursor-not-allowed border border-white/22 bg-transparent text-white opacity-45';

const WORDS: Record<Exclude<GuestJoinState, 'hidden'>, { eyebrow: string; button: string }> = {
  ask: { eyebrow: 'You are watching', button: 'Ask to join' },
  askOff: { eyebrow: 'You are watching', button: 'Waiting for seat' },
  pending: { eyebrow: 'Request sent', button: 'Cancel request' },
  approved: { eyebrow: 'Approved · Waiting for deal', button: 'Give up seat' },
};

export interface JoinPanelProps {
  game: Game;
  userId: string | null;
}

export function JoinPanel({ game, userId }: JoinPanelProps) {
  const gameId = game._id;
  const players = useFind<Player>(() => Players.find({ gameId }), [gameId]) ?? [];
  // The publication sends the game's pending and approved rows and the reader's own.
  const requests = useFind<JoinRequestDoc>(() => JoinRequests.find({ gameId }), [gameId]) ?? [];
  // `onlineUsers` sends only the accounts that are online, so a missing one is offline.
  const ownerOnline = useTracker(
    () => Boolean(game.userId && Meteor.users.findOne(game.userId)?.status?.online),
    [game.userId]
  );
  // Off while a call is on its way, so a double click cannot bring back the server's refusal
  // of the second as a dialog.
  const [busy, setBusy] = useState(false);

  // `getBoard` throws on a board the catalog lost; no seat to ask for, as the server's 409.
  const limit = BoardBox.hasBoard(game.boardName)
    ? seatLimit(game, BoardBox.getBoard(game.boardName))
    : 0;
  const state = guestJoinState({
    signedIn: userId !== null,
    game: {
      started: game.started,
      ended: game.gamePhase === GameState.PHASE.ENDED,
      joinRequestsClosed: game.joinRequestsClosed,
    },
    hasSeat: players.some((player) => player.userId === userId),
    request: requests.find((request) => request.userId === userId),
    freeSeats: freeSeats(limit, players, requests),
    openSeats: openSeats(limit, players, requests),
    ownerOnline,
  });
  if (state === 'hidden') return null;

  const asking = state === 'ask' || state === 'askOff';
  const off = busy || state === 'askOff';
  const send = () => {
    setBusy(true);
    // Withdrawing a request and giving up an approved seat are the same call.
    (asking ? requestJoin : cancelJoinRequest)({ gameId })
      .catch((error) => modalAlert(error.reason))
      .finally(() => setBusy(false));
  };
  const variant = asking ? (off ? PRIMARY_OFF : PRIMARY) : off ? GHOST_OFF : GHOST;

  return (
    // Polite, so a screen reader hears the owner's answer arrive.
    <div className={BOX} aria-live="polite">
      <p className={state === 'approved' ? EYEBROW_APPROVED : EYEBROW}>{WORDS[state].eyebrow}</p>
      <button
        type="button"
        className={`${BTN} ${asking ? ASK_SIZE : GHOST_SIZE} ${variant}`}
        disabled={off}
        onClick={send}
      >
        {WORDS[state].button}
      </button>
    </div>
  );
}

// The room's messages, the send form, and the button that leaves or closes the game.
// Replaces the `chat` template. `ChatPanel` rather than `Chat` because the collection this
// file reads is `Chat` — the clash `players` → `PlayerList` solved at step 4.
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import type { Mongo } from 'meteor/mongo';
import { useNavigate } from 'react-router';
import { useFind, useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { CHAT_MESSAGE_MAX } from '../../../both/chatMessage.ts';
import { GameState } from '../../../both/gamestate.ts';
import { addMessage, chatClosesAt } from '../../../both/methods/chat.ts';
import { leaveGame } from '../../../both/methods/games.ts';
import { Chat } from '../../../collections/chat.ts';
import { Games } from '../../../collections/games.ts';
import { Players } from '../../../collections/players.ts';
import type { PlayerDoc } from '../../../collections/players.ts';
import { modalAlert, modalConfirm } from '../../helper/modalDialogs.ts';
import { paths } from '../routes.ts';
import { useRouteName, useRouteParam } from '../useRouteParam.ts';
import { ChatLines } from './ChatLines.tsx';

const INPUT =
  'h-12 w-full rounded-control border border-white/16 bg-raised px-3.5 text-base text-white placeholder:text-muted focus:border-teal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const SEND =
  'h-12 shrink-0 cursor-pointer rounded-control border-0 bg-brand px-4 text-base font-semibold text-white hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal disabled:cursor-wait disabled:opacity-60 disabled:hover:bg-brand';
// The form's 48px, so nothing below moves when the chat closes. The rule inside needs `w-full`:
// a flex column's auto side margins would shrink the empty rule to nothing but its star.
const CLOSED = 'mt-4 flex h-12 flex-col justify-center';
const GHOST =
  'inline-flex h-10 cursor-pointer items-center justify-center rounded-control border border-white/22 bg-transparent px-4 text-sm font-semibold text-white hover:border-white/40 hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-white/22 disabled:hover:bg-transparent';

// Whether the time `at` has come, rendering again once when it does.
function useReached(at: number | undefined) {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (at === undefined) return () => {};
      const timer = setTimeout(notify, Math.max(0, at - Date.now()));
      return () => clearTimeout(timer);
    },
    [at]
  );
  return useSyncExternalStore(subscribe, () => at !== undefined && Date.now() >= at);
}

export function ChatPanel() {
  const routeGameId = useRouteParam('_id');
  const routeName = useRouteName();
  const navigate = useNavigate();
  const roomId = routeGameId || 'global';
  const chatLoading = useSubscribe('chat', roomId);

  // Unfiltered on purpose, as the helper this replaces was: the `chat` publication sends one
  // room, so the local collection is that room.
  const messages = useFind(() => Chat.find());
  const game = useTracker(
    () => (routeGameId ? Games.findOne(routeGameId) : undefined),
    [routeGameId]
  );
  const userId = useTracker(() => Meteor.userId());
  // The lives of the reader's robot in this room, or null for a reader holding none.
  const seatLives = useTracker(() => {
    // `{robotId: {$ne: null}}` is Mongo's "neither null nor missing" — a seat taken before
    // the game started has no robot yet. The assertion records that PlayerDoc types
    // `robotId` as an optional string, so the selector type has no way to accept the null.
    const seat = {
      gameId: roomId,
      userId,
      robotId: { $ne: null },
    } as unknown as Mongo.Selector<PlayerDoc>;
    return Players.findOne(seat)?.lives ?? null;
  }, [roomId, userId]);
  const inGame = seatLives !== null;
  // Played and lost: `leaveGame` refuses this player in every phase, so closing is all that is
  // left, as for an onlooker.
  const outOfLives = seatLives !== null && seatLives <= 0;

  const gameEnded = game?.gamePhase === GameState.PHASE.ENDED;
  // `addMessage` refuses a message from this moment on, so the form goes with it.
  const chatClosed = useReached(game && chatClosesAt(game));
  // canLeaveActiveGame(), as it stood: the only thing that holds a player is a started game
  // that has not ended and is not in the program phase.
  const canLeave =
    !game || !game.started || gameEnded || game.gamePhase === GameState.PHASE.PROGRAM;

  const [draft, setDraft] = useState('');
  // A message on its way, until the server answers. The text stays in the box till then, so
  // without this a second Enter would send the same line twice. The button shows it, and takes
  // no press meanwhile; the box stays open for the next line.
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  // The lines arrive in batches, so the room stays empty until they are all in.
  const loading = chatLoading();
  const landed = useRef(false);

  // The `onRendered` this replaced glided down from the oldest line on every load. Now the
  // room's first landing jumps before paint, and only a line that comes after it glides.
  useLayoutEffect(() => {
    const printer = scroller.current;
    if (loading || !printer) {
      landed.current = false;
      return;
    }
    printer.scrollTo({
      top: printer.scrollHeight,
      behavior: landed.current ? 'smooth' : 'instant',
    });
    landed.current = true;
  }, [messages.length, loading]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Only spaces counts as empty; the server refuses it too.
    if (!draft.trim() || sending) return;

    // The box stays editable while the message is on its way, so it is cleared only if it
    // still holds what was sent: anything else is the next message, typed in the meantime.
    const sent = draft;
    setSending(true);
    addMessage({ gameId: roomId, message: sent })
      .then(
        () => setDraft((current) => (current === sent ? '' : current)),
        (error) => modalAlert(error.reason)
      )
      .finally(() => setSending(false));
  }

  async function onExit() {
    // `game!`: holding a robot in this room means the game document is here too. Where it
    // is not, this throws the TypeError the Blaze handler threw.
    if (inGame && !outOfLives && game!.gamePhase !== GameState.PHASE.ENDED) {
      if (
        await modalConfirm(
          'If you leave, you will forfeit the game, are you sure you want to give up?'
        )
      ) {
        // A refusal leaves the player seated (the phase can move on while the dialog is
        // open), so they stay on the board with the reason, not on the list.
        leaveGame({ gameId: game!._id }).then(
          () => navigate(paths.gameList()),
          (error) => modalAlert(error.reason)
        );
      }
    } else {
      navigate(paths.gameList());
    }
  }

  // The template's three-branch `{{#if}}`. Only the leave branch can be disabled: an
  // onlooker watching a board they hold no robot on has nothing to forfeit.
  let exitLabel = null;
  let exitDisabled = false;
  if (gameEnded || outOfLives) {
    exitLabel = 'Close game';
  } else if (inGame) {
    exitLabel = 'Leave game';
    exitDisabled = !canLeave;
  } else if (routeName === 'board.page') {
    exitLabel = 'Close game';
  }

  return (
    <>
      <div className="chat">
        <h3 className="mt-0 text-2xl">Chat</h3>
        <hr className="star-well mt-3 mb-7" />
        <div ref={scroller} className="messages rounded-control bg-raised text-sm leading-[1.45]">
          <ChatLines lines={loading ? [] : messages} viewerId={userId} />
        </div>
      </div>
      {chatClosed ? (
        <div className={CLOSED}>
          {/* Only the rule shows; a screen reader still hears why the form went. */}
          <hr className="star-well my-0 w-full" />
          <p className="sr-only">Chat closed</p>
        </div>
      ) : (
        <form className="mt-4 flex gap-2" onSubmit={onSubmit}>
          <input
            className={INPUT}
            name="message"
            type="text"
            placeholder="Enter a message"
            maxLength={CHAT_MESSAGE_MAX}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <input
            className={SEND}
            type="submit"
            value={sending ? 'Sending…' : 'Send'}
            disabled={sending}
          />
        </form>
      )}
      {exitLabel && (
        <div className="exit text-center">
          <button
            type="button"
            className={GHOST}
            disabled={exitDisabled}
            title={exitDisabled ? 'You can only leave during the program phase' : undefined}
            onClick={onExit}
          >
            {exitLabel}
          </button>
        </div>
      )}
    </>
  );
}

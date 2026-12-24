// The owner's answer to a guest who asks for a seat in a started game: one row per waiting
// request, oldest first, each with Deny and Approve, and a switch that turns requests off.
// A strip in the right column, not a dialog: a modal would block the owner's cards while the
// round clock runs. Shown only while there is something to answer, which the server agrees
// to only in a started game that has not ended.
import { useState } from 'react';
import { useFind, useTracker } from 'meteor/react-meteor-data';
import { GameState } from '../../../both/gamestate.ts';
import { answerJoinRequest } from '../../../both/methods/games.ts';
import { Games } from '../../../collections/games.ts';
// Aliased: this component has the collection's name.
import {
  JOIN_REQUEST_STATUS,
  JoinRequests as JoinRequestRows,
} from '../../../collections/joinRequests.ts';
import type { JoinRequestDoc } from '../../../collections/joinRequests.ts';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { Panel } from '../layout/Panel.tsx';
import { accountName, UserName } from '../users/UserName.tsx';
import { useRouteParam } from '../useRouteParam.ts';
import { Switch } from './Switch.tsx';

// The panel's 24px sides but 16px top and bottom, and a teal edge so it reads as news.
const STRIP = 'border-teal py-4';
const EYEBROW = 'text-xs leading-none font-semibold tracking-[.08em] text-teal uppercase';
const ROW = 'flex items-center justify-between gap-3 rounded-control bg-raised py-2 pr-2 pl-3';
const NAME = 'min-w-0 text-left text-sm leading-[1.2] font-semibold wrap-anywhere';
const BTN =
  'inline-flex h-9 max-md:h-11 items-center justify-center rounded-control px-3 text-sm font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const GHOST =
  'cursor-pointer border border-white/22 bg-transparent text-white hover:border-white/40 hover:bg-raised';
const GHOST_OFF = 'cursor-not-allowed border border-white/22 bg-transparent text-white opacity-45';
const PRIMARY =
  'cursor-pointer border-0 bg-brand text-white hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)]';
const PRIMARY_OFF = 'cursor-not-allowed border-0 bg-brand text-white opacity-45';

interface RowProps {
  request: JoinRequestDoc;
  // Settles when the server has answered, a refusal included.
  answer: (userId: string, approve: boolean) => Promise<unknown>;
}

function RequestRow({ request, answer }: RowProps) {
  // The name the row shows, for the buttons' labels.
  const name = useTracker(() => accountName(request.userId), [request.userId]) ?? request.name;
  // Off while an answer is on its way: the server writes a double click once and refuses the
  // second, and the owner would get that refusal as a dialog.
  const [busy, setBusy] = useState(false);
  const send = (approve: boolean) => {
    setBusy(true);
    answer(request.userId, approve).finally(() => setBusy(false));
  };
  return (
    <li className={ROW}>
      <UserName userId={request.userId} name={request.name} className={NAME} />
      <span className="flex flex-none gap-2">
        <button
          type="button"
          className={`${BTN} ${busy ? GHOST_OFF : GHOST}`}
          aria-label={`Deny ${name}`}
          disabled={busy}
          onClick={() => send(false)}
        >
          Deny
        </button>
        <button
          type="button"
          className={`${BTN} ${busy ? PRIMARY_OFF : PRIMARY}`}
          aria-label={`Approve ${name}`}
          disabled={busy}
          onClick={() => send(true)}
        >
          Approve
        </button>
      </span>
    </li>
  );
}

export function JoinRequests() {
  const gameId = useRouteParam('_id');
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const userId = useTracker(() => Meteor.userId());
  const requests =
    useFind<JoinRequestDoc>(
      () =>
        gameId
          ? JoinRequestRows.find(
              { gameId, status: JOIN_REQUEST_STATUS.PENDING },
              { sort: { askedAt: 1 } }
            )
          : null,
      [gameId]
    ) ?? [];

  // Hidden for the same reasons `answerJoinRequest` refuses: not the owner, or not running.
  const running = game?.started === true && game.gamePhase !== GameState.PHASE.ENDED;
  if (!game || game.userId !== userId || !running || requests.length === 0) return null;
  return <Strip gameId={game._id} requests={requests} />;
}

interface StripProps {
  gameId: string;
  requests: JoinRequestDoc[];
}

// Its own component so the switch goes with the strip: the board page keeps `JoinRequests`
// mounted, and a request that arrives later must not find the switch still on.
function Strip({ gameId, requests }: StripProps) {
  // Off until the owner turns it on; a reload sets it back. It rides on every answer, and the
  // server acts on it only for the answer that leaves no request waiting.
  const [stopRequests, setStopRequests] = useState(false);

  const answer = (requestUserId: string, approve: boolean) =>
    answerJoinRequest({ gameId, userId: requestUserId, approve, stopRequests }).catch((error) =>
      modalAlert(error.reason)
    );

  return (
    // Its own panel, so the card panel's countdown color stays on the card panel.
    <Panel className={STRIP} aria-live="polite">
      <p className={EYEBROW}>Join requests · {requests.length}</p>
      <ul className="mt-3 flex flex-col gap-2">
        {requests.map((request) => (
          <RequestRow key={request._id} request={request} answer={answer} />
        ))}
      </ul>
      <div className="mt-3 flex justify-center">
        <Switch checked={stopRequests} onChange={setStopRequests}>
          Disable join requests
        </Switch>
      </div>
    </Panel>
  );
}

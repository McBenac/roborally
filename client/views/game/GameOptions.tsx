// The lobby's game options: for now one, timed rounds. The owner picks Off or a round length
// until the game starts; everybody else reads the answer. Shown on the lobby only.
import { useId } from 'react';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { clockSeconds, ROUND_SECONDS } from '../../../both/clock.ts';
import { setTimedRounds } from '../../../both/methods/games.ts';
import { Games } from '../../../collections/games.ts';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { RadioGroup } from './RadioGroup.tsx';

// Five equal tracks, as wide as the panel allows up to 260px. Five need 230px; beside the
// player options the panel is 170px inside at the 768px viewport, so there Off takes a row of
// its own over the lengths two by two.
const GROUP =
  'mx-auto grid w-full max-w-[260px] grid-cols-2 gap-1 rounded-2xl bg-raised p-1 @max-[230px]:[&>:first-child]:col-span-2 @min-[230px]:grid-cols-5 @min-[230px]:rounded-full';
// The answer for everybody who cannot change it: outlined, so it reads as a fact, not a choice.
const ANSWER =
  'inline-flex h-[22px] items-center rounded-full border border-line px-2 text-xs font-semibold whitespace-nowrap text-white';

// Off, then the lengths. The radios' names are contract: the browser journey clicks `60s`
// and `Off`.
const CHOICES = [null, ...ROUND_SECONDS];
const RADIOS = CHOICES.map((choice) => ({ label: choice === null ? 'Off' : `${choice}s` }));

export function GameOptions() {
  const gameId = useRouteParam('_id');
  useSubscribe('games');
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const userId = useTracker(() => Meteor.userId());
  const labelId = useId();

  if (!game) return null;

  const seconds = game.timedRounds ? game.roundSeconds : null;
  const checked = CHOICES.findIndex((choice) => choice === seconds);
  // Hidden for the same reasons `setTimedRounds` refuses: not the owner, or too late.
  const canChange = game.userId === userId && !game.started;

  const choose = (index: number) => {
    const choice = CHOICES[index];
    // Off keeps the stored length, so turning the option back on starts from it.
    setTimedRounds({
      gameId: game._id,
      timedRounds: choice !== null,
      roundSeconds: choice ?? game.roundSeconds,
    }).catch((error) => modalAlert(error.reason));
  };

  return (
    <>
      <h3 className="mt-0 text-2xl">Game options</h3>
      <hr className="star-well mt-3 mb-7" />
      <dl>
        <dt id={labelId} className="text-sm font-semibold text-muted">
          Timed rounds
        </dt>
        <dd className="@container mt-2">
          {canChange ? (
            <RadioGroup
              labelledBy={labelId}
              className={GROUP}
              choices={RADIOS}
              checked={checked}
              onChoose={choose}
            />
          ) : (
            <span className={ANSWER}>{seconds === null ? 'Off' : `${seconds} seconds`}</span>
          )}
        </dd>
      </dl>
      {/* Off still has a clock: the last player to program gets one. */}
      <p className="mt-3 mb-0 text-sm text-muted">
        {seconds === null ? 'Last player' : 'All players'}, {clockSeconds(game)} seconds to program.
        Empty registers are filled at random.
      </p>
    </>
  );
}

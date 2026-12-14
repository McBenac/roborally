// The lobby's player options: how many seats the game has, the robots' shape, and whether a
// guest may ask for a seat once it has started. The owner sets all three until the start;
// everybody else reads them. Beside the game options on the lobby, and nowhere else.
import { useId } from 'react';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { BoardBox } from '../../../both/board_box.ts';
import { setGameRobotShape, setJoinRequests, setMaxPlayers } from '../../../both/methods/games.ts';
import { isRobotShape, ROBOT_SHAPE_NAMES } from '../../../both/robotShapes.ts';
import type { RobotShape } from '../../../both/robotShapes.ts';
import { Games } from '../../../collections/games.ts';
import { Players } from '../../../collections/players.ts';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { RadioGroup } from './RadioGroup.tsx';
import { RobotShapeGroup, ShapePicture } from './RobotShapeGroup.tsx';
import { Switch } from './Switch.tsx';

// One track per number, as wide as the panel: eight on every board on the page. Eight need
// 240px, and the panel is 170px inside at the 768px viewport, so there they go four by two.
const GROUP =
  'grid w-full grid-cols-4 gap-1 rounded-2xl bg-raised p-1 @min-[240px]:grid-flow-col @min-[240px]:grid-cols-none @min-[240px]:auto-cols-fr @min-[240px]:rounded-full';
const LABEL = 'text-sm font-semibold text-muted';
// The answers for everybody who cannot change them, in the game options' look.
const ANSWER =
  'inline-flex h-[22px] items-center rounded-full border border-line px-2 text-xs font-semibold whitespace-nowrap text-white';
// The robots' answer: the pill, with the shape's robot to its left when one is set.
const SHAPE_ANSWER = 'inline-flex items-center gap-2';
const SHAPE_ANSWER_ROBOT = 'size-[22px] flex-none';

export function PlayerOptions() {
  const gameId = useRouteParam('_id');
  useSubscribe('games');
  const playersLoading = useSubscribe(gameId ? 'players' : undefined, gameId)();
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const seated = useTracker(() => (gameId ? Players.find({ gameId }).count() : 0), [gameId]);
  const userId = useTracker(() => Meteor.userId());
  const labelId = useId();
  const robotsId = useId();

  // Until the seats arrive, a number under the seated count would read as one to pick.
  if (!game || playersLoading) return null;

  // Hidden for the same reasons the two methods refuse: not the owner, or too late.
  const canChange = game.userId === userId && !game.started;
  // `setMaxPlayers` refuses a board the catalog lost, so that board gets the answer instead.
  const board = BoardBox.hasBoard(game.boardName) ? BoardBox.getBoard(game.boardName) : undefined;
  const closed = game.joinRequestsClosed ?? false;
  // A value a later release dropped draws every robot as if unset, so it reads that way too.
  const gameShape = isRobotShape(game.robotShape) ? game.robotShape : '';

  const numbers = Array.from({ length: board?.max_player ?? 0 }, (_, i) => i + 1);
  const radios = numbers.map((n) => ({ label: String(n), disabled: n < seated }));

  const chooseSeats = (index: number) => {
    setMaxPlayers({ gameId: game._id, maxPlayers: numbers[index] }).catch((error) =>
      modalAlert(error.reason)
    );
  };
  const chooseShape = (shape: RobotShape | '') => {
    setGameRobotShape({ gameId: game._id, shape }).catch((error) => modalAlert(error.reason));
  };
  const switchRequests = (value: boolean) => {
    setJoinRequests({ gameId: game._id, closed: value }).catch((error) => modalAlert(error.reason));
  };

  return (
    <>
      <h3 className="mt-0 text-2xl">Player options</h3>
      <hr className="star-well mt-3 mb-7" />
      <dl>
        <dt id={labelId} className={LABEL}>
          Max players
        </dt>
        <dd className="@container mt-2">
          {canChange && board ? (
            <RadioGroup
              labelledBy={labelId}
              className={GROUP}
              choices={radios}
              checked={numbers.indexOf(game.max_player)}
              onChoose={chooseSeats}
            />
          ) : (
            <span className={ANSWER}>{game.max_player}</span>
          )}
        </dd>
        <dt id={robotsId} className={`mt-4 ${LABEL}`}>
          Robots
        </dt>
        <dd className="mt-2">
          {canChange ? (
            <RobotShapeGroup
              labelledBy={robotsId}
              playersChoose
              checked={gameShape}
              onChoose={chooseShape}
            />
          ) : (
            <span className={SHAPE_ANSWER}>
              {gameShape && <ShapePicture shape={gameShape} className={SHAPE_ANSWER_ROBOT} />}
              <span className={ANSWER}>
                {gameShape ? ROBOT_SHAPE_NAMES[gameShape] : 'Player profile'}
              </span>
            </span>
          )}
        </dd>
        {!canChange && (
          <>
            <dt className={`mt-4 ${LABEL}`}>Join requests</dt>
            <dd className="mt-2">
              <span className={ANSWER}>{closed ? 'Disabled' : 'Allowed'}</span>
            </dd>
          </>
        )}
      </dl>
      {canChange && (
        // It follows the game document, a round trip after the click, as the radios do.
        <div className="mt-4 flex justify-center">
          <Switch checked={closed} onChange={switchRequests}>
            Disable join requests
          </Switch>
        </div>
      )}
    </>
  );
}

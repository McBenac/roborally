// `/select/:_id`: the board catalog, alone in one panel; picking a board goes back to the
// lobby, which has the actions, seats and game options. The route used to hold the page on
// the loading template until its two subscriptions landed, then send an unknown game home
// and a started one to its board; the same three steps, in the same order, as one component.
// An id that names no game is the 404 now, and only a game removed under the reader goes home.
import { Navigate } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { Games } from '../../../collections/games.ts';
import { BoardSelect } from '../game/BoardSelect.tsx';
import { useGameFeed } from '../game/useGameFeed.ts';
import { Loading } from '../layout/Loading.tsx';
import { Panel } from '../layout/Panel.tsx';
import { paths } from '../routes.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { NotFoundPage } from './NotFoundPage.tsx';

export function BoardSelectPage() {
  const gameId = useRouteParam('_id');
  const feed = useGameFeed(gameId);
  const playersLoading = useSubscribe(gameId ? 'players' : undefined, gameId)();
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);

  if (feed === 'missing') return <NotFoundPage />;
  if (feed === 'gone') return <Navigate to={paths.gameList()} replace />;
  if (feed === 'loading' || playersLoading || !game || !gameId) return <Loading />;
  if (game.started) return <Navigate to={paths.board(gameId)} replace />;

  return (
    <Panel>
      <BoardSelect />
    </Panel>
  );
}

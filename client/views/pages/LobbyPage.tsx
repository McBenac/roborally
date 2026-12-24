// `/games/:_id`: the lobby — the chosen board on the left, where the board page will draw it
// once the game starts, and the game and player options side by side under it; the actions,
// the seats and the chat on the right, the chat last, where every page keeps it. Once the game starts, the page is the board's: a replacing redirect,
// so the back button does not bounce the player forward again. The route used to do this
// in its action; the `gamePageActions` autorun did it a second time, and that copy is gone.
import { Navigate } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { Games } from '../../../collections/games.ts';
import { ChatPanel } from '../chat/ChatPanel.tsx';
import { GameActions } from '../game/GameActions.tsx';
import { GameOptions } from '../game/GameOptions.tsx';
import { PlayerList } from '../game/PlayerList.tsx';
import { PlayerOptions } from '../game/PlayerOptions.tsx';
import { SelectedBoard } from '../game/SelectedBoard.tsx';
import { useGameFeed } from '../game/useGameFeed.ts';
import { Panel } from '../layout/Panel.tsx';
import { paths } from '../routes.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { NotFoundPage } from './NotFoundPage.tsx';

export function LobbyPage() {
  const gameId = useRouteParam('_id');
  const feed = useGameFeed(gameId);
  // The reader's own row tells `GameActions` the owner removed them.
  useSubscribe(gameId ? 'joinRequests' : undefined, gameId);
  const started = useTracker(() => Boolean(gameId && Games.findOne(gameId)?.started), [gameId]);

  // A game removed under the reader stays this page's: `GameActions` says so and goes home.
  if (feed === 'missing') return <NotFoundPage />;
  if (started && gameId) return <Navigate to={paths.board(gameId)} replace />;

  return (
    <div className="cols">
      {/* On a phone the two columns are one: the board, the actions, the seats, then the options
          and the chat, so Start game is not under every option. */}
      <div className="stack max-md:contents">
        <Panel>
          <SelectedBoard />
        </Panel>
        {/* Two columns with the page's gap: on the 1248px page, 380px each. */}
        <div className="grid grid-cols-2 gap-6 max-md:order-1 max-md:grid-cols-1">
          <Panel>
            <GameOptions />
          </Panel>
          <Panel>
            <PlayerOptions />
          </Panel>
        </div>
      </div>
      <div className="stack right-panel max-md:contents">
        <Panel>
          <GameActions />
        </Panel>
        <Panel>
          <PlayerList />
        </Panel>
        <Panel className="max-md:order-2">
          <ChatPanel />
        </Panel>
      </div>
    </div>
  );
}

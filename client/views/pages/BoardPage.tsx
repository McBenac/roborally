// `/board/:_id`: the board on the left; the owner's join requests, the card panel and the
// game's chat on the right. The subscriptions were the route's and are this page's now;
// `joinRequests` feeds the owner's strip and an onlooker's box on the card panel.
// Subscribing to `players` is also what tells the server somebody is waiting on this game —
// see server/publications.ts. A game that has not started is the lobby's: its robots have no
// start point yet, and the address can still be opened from a shared or saved link.
import { Navigate } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { Games } from '../../../collections/games.ts';
import { Board } from '../board/Board.tsx';
import { CardPanel } from '../cards/CardPanel.tsx';
import { ChatPanel } from '../chat/ChatPanel.tsx';
import { JoinRequests } from '../game/JoinRequests.tsx';
import { useGameFeed } from '../game/useGameFeed.ts';
import { Panel } from '../layout/Panel.tsx';
import { paths } from '../routes.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { NotFoundPage } from './NotFoundPage.tsx';

export function BoardPage() {
  const gameId = useRouteParam('_id');
  const feed = useGameFeed(gameId);
  const playersLoading = useSubscribe(gameId ? 'players' : undefined, gameId)();
  useSubscribe(gameId ? 'cards' : undefined, gameId);
  const requestsLoading = useSubscribe(gameId ? 'joinRequests' : undefined, gameId)();
  const waiting = useTracker(
    () => Boolean(gameId && Games.findOne(gameId, { fields: { started: 1 } })?.started === false),
    [gameId]
  );

  if (feed === 'missing') return <NotFoundPage />;
  // A game everyone left is removed under whoever still watches it. No dialog, unlike the
  // lobby's: the last player's own leave removes the game under them too.
  if (feed === 'gone') return <Navigate to={paths.gameList()} replace />;
  // Replacing, as the lobby does the other way once the game starts.
  if (waiting && gameId) return <Navigate to={paths.lobby(gameId)} replace />;

  return (
    <div className="cols">
      <Panel tight>
        <Board />
      </Panel>
      {/* `right-panel` is contract: the browser journey reads the phase heading under it. */}
      <div className="stack right-panel">
        {/* A panel of its own above the cards, and nothing at all while nobody waits. */}
        <JoinRequests />
        {/* The card panel writes `data-countdown` on its root, and the panel's stylesheet
            recolours itself from that through `:has()`. */}
        <Panel>
          <CardPanel seatsLoaded={!playersLoading && !requestsLoading} />
        </Panel>
        <Panel>
          <ChatPanel />
        </Panel>
      </div>
    </div>
  );
}

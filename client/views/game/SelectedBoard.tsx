// The board the game will be played on, at preview size, with the owner's way into the
// board-select page. Replaces the `selectedBoard` template.
import type { MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import type { Board } from '../../../both/board.ts';
import { BoardBox } from '../../../both/board_box.ts';
import { Games } from '../../../collections/games.ts';
import { Thumbnail } from '../board/Thumbnail.tsx';
import { paths } from '../routes.ts';
import { useRouteParam } from '../useRouteParam.ts';

// The thumbnail's captions, a 13px muted meta row. They belong to Thumbnail, which board
// select styles differently, so each call site says what it wants.
const PREVIEW = '[&_span]:text-[13px] [&_span]:text-muted';
// The board's name under the panel heading, in the look of the owner's eyebrow beside it.
// That one is inside its h2 and takes the heading font from there; this one has to ask.
const BOARD_TITLE =
  'mt-1 mb-0 font-display text-xs font-semibold tracking-[.08em] text-muted uppercase';
const CHANGE_BOARD =
  'inline-flex h-10 max-md:h-11 items-center justify-center rounded-control border border-white/22 px-4 text-sm font-semibold text-white no-underline hover:border-white/40 hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';

// Larger than board select's, because the lobby's left column has the room: 384px across a
// 12-wide board. A tall board shrinks, so the panel stays near the height of the column beside it.
const LOBBY_TILE_SIZE = 32;
const LOBBY_MAX_HEIGHT = 640;

function lobbyTileSize(board: Board) {
  return Math.min(LOBBY_TILE_SIZE, Math.floor(LOBBY_MAX_HEIGHT / board.height));
}

export function SelectedBoard() {
  const gameId = useRouteParam('_id');
  const navigate = useNavigate();
  useSubscribe('games');
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const userId = useTracker(() => Meteor.userId());

  // Through the client's getter, not `game.board()`: a name the catalog lost still draws.
  const board = game ? BoardBox.getBoardOrPlaceholder(game.boardName) : undefined;

  function onSelect(event: MouseEvent) {
    event.preventDefault();
    if (game) navigate(paths.boardSelect(game._id));
  }

  return (
    <>
      <h3 className="mt-0 mb-0 text-lg">Board</h3>
      {board && <p className={BOARD_TITLE}>{board.title}</p>}
      <hr className="star-well mt-3 mb-7" />
      {/* clear: both, because the panel above it ends in floated captions of its own. As
          wide as the board, so its two floated captions sit under the board's corners. */}
      <div className="@container clear-both">
        <div className={`selected-board mx-auto w-fit ${PREVIEW}`}>
          {/* Only the seats the game has: a new number redraws the preview for everybody. */}
          {board && game && (
            <Thumbnail
              board={board}
              tileSize={lobbyTileSize(board)}
              fit
              showTitle={false}
              showStart={game.max_player}
            />
          )}
        </div>
      </div>
      {game && game.userId === userId && (
        // The captions inside .selected-board float, so this row has to clear them; the
        // Blaze version did not and the button sat on top of them.
        <p className="mt-4 clear-both text-center">
          {/* `select` is contract: the browser journey clicks `a.select`. */}
          <a className={`${CHANGE_BOARD} select`} href="#" onClick={onSelect}>
            Change board
          </a>
        </p>
      )}
    </>
  );
}

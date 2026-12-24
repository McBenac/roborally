// The board catalog, one tab per visible group, with the game's current board ringed.
// Replaces the `boardselect` template, whose three pill tabs are component state here.
import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { BoardBox, type BoardGroup } from '../../../both/board_box.ts';
import { selectBoard } from '../../../both/methods/games.ts';
import { Games } from '../../../collections/games.ts';
import { Thumbnail } from '../board/Thumbnail.tsx';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { paths } from '../routes.ts';
import { useRouteParam } from '../useRouteParam.ts';

// The selected and idle halves below carry the whole of their own colour for the same reason a
// component splits a variant: two utilities for one property are ordered by the generated
// stylesheet, not by the order they are written in the class attribute.
const TABLIST = 'inline-flex gap-1 rounded-full bg-raised p-1';
const TAB =
  'h-9 max-md:h-11 max-md:px-3 cursor-pointer rounded-full border-0 px-[18px] text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const TAB_ACTIVE = 'bg-teal text-navy';
const TAB_IDLE = 'bg-transparent text-white/70 hover:bg-raised-hover hover:text-white';
// Four 268px choices with this gap need 1108px; the page's one panel gives 1152 inside. The
// track count comes off the width, so a narrower window drops to three, then two.
// `justify-items-center` sizes each choice to its own thumbnail rather than to the track.
// The titles in the lobby's board-title look, half a line above the board; their color is
// the choice's, below.
const GRID =
  'grid grid-cols-[repeat(auto-fill,minmax(268px,1fr))] justify-items-center gap-x-3 gap-y-5 [&_h4]:mb-2 [&_h4]:font-display [&_h4]:text-xs [&_h4]:font-semibold [&_h4]:tracking-[.08em] [&_h4]:uppercase [&_span]:text-[13px] [&_span]:text-muted';
const CHOICE =
  'boardchoice cursor-pointer rounded-panel border-[2px] p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const CHOICE_SELECTED = 'border-teal [&_h4]:text-teal';
const CHOICE_IDLE = 'border-transparent hover:bg-raised [&_h4]:text-muted';

// Which tab holds the game's board. A board whose group is not shown — a game on a dev
// board — opens the first tab rather than one that is not there.
function tabOf(boardName: string | undefined, tabs: BoardGroup[]) {
  const group = boardName === undefined ? undefined : BoardBox.groupOf(boardName);
  return tabs.find((tab) => tab.id === group?.id)?.id ?? tabs[0].id;
}

export function BoardSelect() {
  const gameId = useRouteParam('_id');
  const navigate = useNavigate();
  useSubscribe('games');
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);

  // Null until the reader picks a tab, so the game decides which one opens — the game
  // document arrives after the first render, and the Blaze helper re-ran when it did.
  const [picked, setPicked] = useState<string | null>(null);
  const tabs = BoardBox.visibleGroups();
  const active = picked ?? tabOf(game?.boardName, tabs);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  function onTabKeys(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (index + step + tabs.length) % tabs.length;
    setPicked(tabs[next].id);
    tabRefs.current[next]?.focus();
  }

  function onChoose(boardName: string) {
    if (!game) return;
    selectBoard({ boardName, gameId: game._id }).then(
      () => navigate(paths.lobby(game._id)),
      (error) => modalAlert(error.reason)
    );
  }

  const shown = tabs.find((tab) => tab.id === active) ?? tabs[0];
  // No game means nothing to select against, exactly as the Blaze helper's empty list did.
  const boards = game ? shown.boards.map((name) => BoardBox.getBoard(name)) : [];

  return (
    <>
      <h3 className="mt-0 text-[22px]">Select board</h3>
      <hr className="star-well mt-3 mb-7" />
      <div role="tablist" aria-label="Course categories" className={TABLIST}>
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`tab-${tab.id}`}
            aria-selected={tab.id === active}
            aria-controls="boardchoices"
            // Roving tabindex: the tablist is one stop, and the arrows move within it.
            tabIndex={tab.id === active ? 0 : -1}
            ref={(element) => {
              tabRefs.current[index] = element;
            }}
            className={`${TAB} ${tab.id === active ? TAB_ACTIVE : TAB_IDLE}`}
            onClick={() => setPicked(tab.id)}
            onKeyDown={(event) => onTabKeys(event, index)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id="boardchoices"
        aria-labelledby={`tab-${active}`}
        className={`${GRID} mt-5`}
      >
        {boards.map((board) => (
          // A div rather than a button because the choice holds a heading; the role and
          // the key handler are what the Blaze version's bare click target never had.
          <div
            key={board.name}
            role="button"
            tabIndex={0}
            aria-current={board.name === game?.boardName ? 'true' : undefined}
            className={`${CHOICE} ${board.name === game?.boardName ? CHOICE_SELECTED : CHOICE_IDLE}`}
            onClick={() => onChoose(board.name)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              onChoose(board.name);
            }}
          >
            <Thumbnail board={board} extraClass="mx-auto overflow-hidden rounded-sm" />
          </div>
        ))}
      </div>
    </>
  );
}

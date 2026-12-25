// The board in play: the announce strip, the tile floor, every robot and its archive
// marker, the laser beams, the respawn pickers, the announced card, and the game-over
// notice. Replaces the `board` template. The geometry — tiles, robots, lasers, the
// announce card's animation — stays in game.css; this file positions things from one
// measured number, the tile size, and drives the animations imperatively (D10).
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { useFind, useTracker } from 'meteor/react-meteor-data';
import { BoardBox } from '../../../both/board_box.ts';
import { CardLogic } from '../../../both/cardlogic.ts';
import { GameLogic } from '../../../both/gamelogic.ts';
import { GameState } from '../../../both/gamestate.ts';
import { selectRespawnDirection, selectRespawnPosition } from '../../../both/methods/games.ts';
import { robotShapeFor } from '../../../both/robotShapes.ts';
import { Games } from '../../../collections/games.ts';
import type { Game } from '../../../collections/games.ts';
import { Players } from '../../../collections/players.ts';
import type { Player, PlayerDoc } from '../../../collections/players.ts';
import { modalAlert } from '../../helper/modalDialogs.ts';
import { columnHeightFor, tileSizeFor } from '../../lib/boardFit.ts';
import type { BoardFit } from '../../lib/boardFit.ts';
import { markerSrc, robotSrc } from '../../lib/robotPictures.ts';
import { useRouteParam } from '../useRouteParam.ts';
import { ArrowsHorizontal } from '../icons/ArrowsHorizontal.tsx';
import { ArrowsVertical } from '../icons/ArrowsVertical.tsx';
import { accountRobotShape } from '../users/robotShape.ts';
import { accountName, UserName } from '../users/UserName.tsx';
import { Tiles } from './Tiles.tsx';
import { useBoardFit } from './useBoardFit.ts';

// The caption over a placeholder board; `board-missing` is what the test reads.
const MISSING =
  'board-missing pointer-events-none absolute inset-x-0 top-0 bottom-(--tile-size) flex items-center justify-center';
const MISSING_CARD =
  'max-w-[70%] rounded-panel border-2 border-teal bg-navy/94 px-8 py-6 text-center text-white shadow-panel';

// The strip is a container: from 800px of it the chips read their longer labels, and under
// 440px the letters and the gaps shrink, so the row never wraps.
const CHIP =
  'relative flex h-[30px] items-center justify-center rounded-card text-[10px] font-semibold tracking-[.02em] whitespace-nowrap uppercase @min-[440px]:text-xs @min-[440px]:tracking-[.04em] max-md:text-[11px]';
const REGISTER_CHIP =
  'min-w-[21px] flex-none max-md:min-w-7 @min-[440px]:min-w-[30px] @min-[440px]:px-2';
const PHASE_CHIP = 'min-w-0 flex-auto';
const NARROW_LABEL = '@min-[800px]:hidden';
const WIDE_LABEL = 'hidden @min-[800px]:inline';
// Each state carries the whole of its own colour, so no two utilities for one property
// ever sit on the chip together. The green is darker than a visited checkpoint's: the state
// is told by colour alone, and white text on that one is hard to read.
const CHIP_PENDING = 'bg-white/8 text-white/78';
const CHIP_ACTIVE = 'bg-teal text-navy-deep';
const CHIP_DONE = 'bg-[#357c35] text-white';
const CHIP_ROW = 'm-0 flex list-none gap-[3px] p-0 @min-[440px]:gap-1';
const STRIP_BOX =
  '@container mx-auto mb-2 flex h-10 min-w-[min(380px,100%)] max-md:min-w-0 items-center rounded-control bg-navy-deep p-[5px]';
const STRIP = `announce-bar ${STRIP_BOX}`;
// Sized from the strip so a long name fits on the one line; twenty wide capitals end in dots.
const WINNER =
  'm-0 min-w-0 flex-1 truncate text-center text-[length:min(18px,3.2cqi)] leading-tight';
// The margins are the gap between the registers and the phases.
const FIT_BUTTON =
  'ml-1.5 flex w-8 shrink-0 max-md:hidden [@media(height<600px)]:hidden cursor-pointer items-center justify-center self-stretch rounded-card border border-white/22 bg-transparent p-0 @min-[440px]:ml-2.5 @min-[440px]:w-9 text-white/78 hover:border-white/40 hover:bg-raised hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';

/** The tile size before the board has been measured, and when there is nothing to measure. */
const DEFAULT_TILE_SIZE = 50;
/** How far in from the robot's facing edge a beam starts. */
const LASER_START_OFFSET = 5;
/** Milliseconds per tile of beam, for the extend and again for the retract. */
const MS_PER_LASER_TILE = 26;

interface Point {
  x: number;
  y: number;
}

type ChipState = 'pending' | 'active' | 'done';

interface Chip {
  name: string;
  // What the strip draws: `wide` where there is room, else `narrow`.
  wide: string;
  narrow: string;
  state: ChipState;
}

function chipClass(state: ChipState) {
  switch (state) {
    case 'active':
      return CHIP_ACTIVE;
    case 'done':
      return CHIP_DONE;
    default:
      return CHIP_PENDING;
  }
}

/** The five register chips. The template's `registerPhases` helper. */
export function registerChips(game: Game): Chip[] {
  return [1, 2, 3, 4, 5].map((register) => ({
    name: `register ${register}`,
    wide: `reg ${register}`,
    narrow: `${register}`,
    state:
      game.playPhaseCount === register
        ? 'active'
        : game.playPhaseCount > register
          ? 'done'
          : 'pending',
  }));
}

const PLAY_PHASE_NAMES: [phase: string, name: string, narrow: string][] = [
  [GameState.PLAY_PHASE.MOVE_BOTS, 'move bots', 'bots'],
  [GameState.PLAY_PHASE.MOVE_BOARD, 'move board', 'board'],
  [GameState.PLAY_PHASE.LASERS, 'fire lasers', 'lasers'],
  [GameState.PLAY_PHASE.CHECKPOINTS, 'checkpoints', 'checks'],
];

/**
 * The four play-phase chips: everything before the current phase is done, the current one
 * is active, the rest are pending. The template's `playPhases` helper — including its
 * quirk that a phase outside the four (reveal, repairs) marks all of them done.
 */
export function playPhaseChips(game: Game): Chip[] {
  let finished = true;
  return PLAY_PHASE_NAMES.map(([phase, name, narrow]) => {
    if (phase === game.playPhase) {
      finished = false;
      return { name, wide: name, narrow, state: 'active' };
    }
    return { name, wide: name, narrow, state: finished ? 'done' : 'pending' };
  });
}

/** The chips as they sit between registers: every one unlit. */
function unlit(chips: Chip[]): Chip[] {
  return chips.map((chip): Chip => ({ ...chip, state: 'pending' }));
}

function ChipRow({
  chips,
  label,
  className,
  chipClassName,
}: {
  chips: Chip[];
  label: string;
  className: string;
  chipClassName: string;
}) {
  return (
    <ol className={`${CHIP_ROW} ${className}`} aria-label={label}>
      {chips.map((chip) => (
        <li
          key={chip.name}
          className={`${CHIP} ${chipClassName} ${chipClass(chip.state)}`}
          aria-current={chip.state === 'active' ? 'step' : undefined}
          data-state={chip.state}
        >
          {/* The whole name, and in words what the color tells. */}
          <span className="sr-only">
            {chip.name}
            {chip.state === 'done' && ', done'}
          </span>
          <span className={NARROW_LABEL} aria-hidden="true">
            {chip.narrow}
          </span>
          <span className={WIDE_LABEL} aria-hidden="true">
            {chip.wide}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** One button for both sizes: it shows, and says, what a press gives. */
function FitButton({ fit, onToggle }: { fit: BoardFit; onToggle: () => void }) {
  const label = fit === 'width' ? 'Fit board to height' : 'Fit board to width';
  return (
    <button
      type="button"
      className={FIT_BUTTON}
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      {fit === 'width' ? <ArrowsVertical size={18} /> : <ArrowsHorizontal size={18} />}
    </button>
  );
}

function position(tileSize: number, x: number, y: number, offsetX = 0, offsetY = 0): Point {
  return { x: tileSize * x + offsetX, y: tileSize * y + offsetY };
}

/** An inline position, usable both as a style and as an animation keyframe. */
function at(point: Point): { left: string; top: string } {
  return { left: `${point.x}px`, top: `${point.y}px` };
}

/** A shift as a transform keyframe. */
function shift(point: Point): { transform: string } {
  return { transform: `translate(${point.x}px, ${point.y}px)` };
}

/** The shift in a computed `transform`: "none", or `matrix(a, b, c, d, x, y)`. */
function shiftOf(transform: string): Point {
  const [, , , , x = 0, y = 0] = (/^matrix\((.*)\)$/.exec(transform)?.[1] ?? '')
    .split(',')
    .map(Number);
  return { x, y };
}

/** What a beam is drawn from. `direction` and `shotDistance` are set on every robot in play. */
export interface Shooter {
  position: PlayerDoc['position'];
  direction: number;
  shotDistance: number;
}

export interface LaserGeometry {
  style: CSSProperties;
  extend: Keyframe;
  retract: Keyframe;
  duration: number;
}

/**
 * A robot's beam: a hairline of `tileSize / 15` starting five pixels in from the robot's
 * facing edge, extended to `shotDistance` tiles and then retracted from the far end. The
 * template's `shots` helper, arithmetic unchanged.
 */
export function laserGeometry(shooter: Shooter, tileWidth: number): LaserGeometry {
  const { direction, shotDistance } = shooter;
  const laserWidth = Math.trunc(tileWidth / 15);
  const beamLength = tileWidth * shotDistance;
  const tailDistance = beamLength - LASER_START_OFFSET;
  const extend: Keyframe = {};
  const retract: Keyframe = {};
  const style: CSSProperties = {};
  let offsetX = 0;
  let offsetY = 0;

  if (direction % 2 === 0) {
    extend.height = `${beamLength}px`;
    retract.height = '0px';
    style.width = `${laserWidth}px`;
    style.height = '0px';
    offsetX = (tileWidth - laserWidth) / 2;
  } else {
    extend.width = `${beamLength}px`;
    retract.width = '0px';
    style.height = `${laserWidth}px`;
    style.width = '0px';
    offsetY = (tileWidth - laserWidth) / 2;
  }

  switch (direction) {
    case GameLogic.UP:
      offsetY = LASER_START_OFFSET;
      break;
    case GameLogic.LEFT:
      offsetX = LASER_START_OFFSET;
      break;
    case GameLogic.DOWN:
      offsetY = tileWidth - LASER_START_OFFSET;
      break;
    case GameLogic.RIGHT:
      offsetX = tileWidth - LASER_START_OFFSET;
      break;
  }

  const origin = position(tileWidth, shooter.position.x, shooter.position.y, offsetX, offsetY);
  switch (direction) {
    case GameLogic.UP:
      extend.top = `${origin.y - tailDistance}px`;
      break;
    case GameLogic.LEFT:
      extend.left = `${origin.x - tailDistance}px`;
      break;
    case GameLogic.DOWN:
      retract.top = `${origin.y + tailDistance}px`;
      break;
    case GameLogic.RIGHT:
      retract.left = `${origin.x + tailDistance}px`;
      break;
  }

  return {
    style: { ...style, ...at(origin) },
    extend,
    retract,
    duration: shotDistance * MS_PER_LASER_TILE,
  };
}

// Flat numbers rather than a Player, so the effect below can list exactly what a beam is
// drawn from and re-fire on nothing else.
interface LaserProps {
  index: number;
  x: number;
  y: number;
  direction: number;
  shotDistance: number;
  tileSize: number;
}

/**
 * One robot's beam for the checkpoints phase: extends as it mounts, retracts a seventh of
 * the way in, and fires again only if what it is drawn from changes. Mounting is what
 * starts the volley, so a player document changing for another reason during the phase
 * does not restart it.
 */
function Laser({ index, x, y, direction, shotDistance, tileSize }: LaserProps) {
  const ref = useRef<HTMLDivElement>(null);
  const shooter: Shooter = { position: { x, y }, direction, shotDistance };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { extend, retract, duration } = laserGeometry(
      { position: { x, y }, direction, shotDistance },
      tileSize
    );
    el.getAnimations().forEach((animation) => animation.cancel());
    el.animate([{}, extend], { duration, fill: 'forwards' });
    const timer = setTimeout(() => {
      ref.current?.animate([{}, retract], { duration, fill: 'forwards' });
    }, duration / 7);
    return () => clearTimeout(timer);
  }, [x, y, direction, shotDistance, tileSize]);

  return (
    <div ref={ref} className={`laser l${index}`} style={laserGeometry(shooter, tileSize).style} />
  );
}

/**
 * Whether a robot's beam is drawn. `shotDistance` is what the server writes as each robot
 * fires, and it flips the play phase to CHECKPOINTS before it starts firing — so on the
 * first turn a robot reaches this phase with no distance at all, and on later turns with
 * the previous round's. A robot without one has not fired yet and draws nothing; the
 * template drew it anyway and its animation threw on a NaN duration, which Tracker
 * swallowed and React would not.
 */
function firesThisRound(player: Player): player is Player & { shotDistance: number } {
  return !player.isPoweredDown() && !player.needsRespawn && typeof player.shotDistance === 'number';
}

/** A tile on offer while the player's robot re-enters the race. */
function RespawnOption({
  tileSize,
  x,
  y,
  dir,
  choosing,
  onChoose,
}: {
  tileSize: number;
  x: number;
  y: number;
  dir?: number;
  choosing: 'position' | 'direction';
  onChoose: () => void;
}) {
  const title =
    choosing === 'position'
      ? 'choose a starting position'
      : 'choose the direction you want to face';
  const label =
    choosing === 'position'
      ? `Start at column ${x + 1}, row ${y + 1}`
      : `Face ${['up', 'right', 'down', 'left'][dir ?? 0]}`;
  return (
    <div
      className={`${choosing}-select pointer`}
      style={at(position(tileSize, x, y))}
      role="button"
      tabIndex={0}
      title={title}
      aria-label={label}
      onClick={onChoose}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onChoose();
      }}
    />
  );
}

export function Board() {
  const gameId = useRouteParam('_id');
  const game = useTracker(() => (gameId ? Games.findOne(gameId) : undefined), [gameId]);
  const userId = useTracker(() => Meteor.userId());
  // Unfiltered by game on purpose, as the helper this replaces was: the `players`
  // publication sends one game's seats, so the local collection is that game's. A seat with
  // no start point is not on the board: every robot in a started game has one, and a seat
  // without is a join's that is on its way out again.
  const players = useFind<Player>(() => Players.find({ start: { $exists: true } })) ?? [];
  // Each player's current name, for the robots' alt text and the announce card's label.
  const names = useTracker(
    () => new Map(players.map((player) => [player._id, accountName(player.userId)])),
    [players]
  );
  // Each player's preferred robot shape, read live as the name is; the game's own wins over it.
  const preferredShapes = useTracker(
    () => new Map(players.map((player) => [player._id, accountRobotShape(player.userId)])),
    [players]
  );

  const boardRef = useRef<HTMLDivElement>(null);
  const spaceRef = useRef<HTMLDivElement>(null);
  const [tileSize, setTileSize] = useState(DEFAULT_TILE_SIZE);
  // One element per robot, by player id, for the glide below.
  const robotEls = useRef(new Map<string, HTMLDivElement>());
  // Each robot's last rendered tile, so a real move can be told from a re-render without
  // reading the DOM — offsetLeft is unreliable while an animation is mid-flight.
  const lastKnown = useRef(new Map<string, Point>());

  const gameEnded = game?.gamePhase === GameState.PHASE.ENDED;
  // One board per game board. `default` stands in until the game arrives; nothing draws
  // it, because `#board` is not rendered. A name the client cannot build draws the pit
  // placeholder rather than throwing out of render.
  const boardName = game?.boardName ?? 'default';
  const board = useMemo(() => BoardBox.getBoardOrPlaceholder(boardName), [boardName]);
  const columns = board.width;
  const rows = board.height;
  const showBoard = game !== undefined;
  const [fit, toggleFit] = useBoardFit(columns, rows);

  // The tile size comes from `.board-space`, an unseen box as wide and as tall as the page
  // leaves room for. Not from the board: a board that watches itself answers its
  // own resize. The `--tile-size` custom property is what game.css sizes the tiles, robots and
  // markers from; the board's own width and height are pinned so the floated tiles wrap
  // exactly once.
  useLayoutEffect(() => {
    const el = boardRef.current;
    const space = spaceRef.current;
    if (!el || !space) return;

    const measure = () => {
      // One row more than the tiles: the parking row, where a robot that is out or waiting
      // to re-enter sits (removePlayerWithDelay parks at y = board.height).
      const room = {
        width: space.offsetWidth,
        height: space.offsetHeight,
        columns,
        rows: rows + 1,
      };
      const size = tileSizeFor(fit, room);
      el.style.setProperty('--tile-size', `${size}px`);
      el.style.width = `${size * columns}px`;
      el.style.height = `${size * (rows + 1)}px`;
      // The right column's height follows the board's; the stylesheet adds the panel round it.
      el.closest<HTMLElement>('.board-page')?.style.setProperty(
        '--column-height',
        `${columnHeightFor(size, room)}px`
      );
      setTileSize(size);
    };
    measure();

    // jsdom has none.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(space);
    return () => observer.disconnect();
  }, [columns, rows, showBoard, fit]);

  // The robot glide. A robot whose tile changed since the last render stands on its new tile
  // at once, and a transform carries it there from where it was visible. A transform, not
  // left/top: Safari does not repaint the box's drop-shadow while left/top animate, so every
  // robot jumped (2026-12-11); the box's `will-change` in game.css keeps it from a ghost. When a glide is still in flight — the server writes a "move 3"
  // as three updates within milliseconds — the visible position is the previous tile plus the
  // running shift, so the three play as one continuous glide rather than three that cancel
  // each other. Without one, the start is the previous tile.
  useLayoutEffect(() => {
    if (!showBoard) return;
    for (const player of players) {
      const previous = lastKnown.current.get(player._id);
      const { x, y } = player.position;
      lastKnown.current.set(player._id, { x, y });
      if (!previous || (previous.x === x && previous.y === y)) continue;

      const el = robotEls.current.get(player._id);
      if (!el) continue;
      const target = position(tileSize, x, y);
      let start = position(tileSize, previous.x, previous.y);
      if (el.getAnimations().length > 0) {
        const inFlight = shiftOf(getComputedStyle(el).transform);
        start = { x: start.x + inFlight.x, y: start.y + inFlight.y };
      }
      el.getAnimations().forEach((animation) => animation.cancel());
      const tilesTraveled =
        Math.max(Math.abs(target.x - start.x), Math.abs(target.y - start.y)) /
        Math.max(tileSize, 1);
      el.animate([shift({ x: start.x - target.x, y: start.y - target.y }), shift({ x: 0, y: 0 })], {
        duration: tilesTraveled * GameLogic.MS_PER_TILE,
      });
    }
  });

  if (!game) {
    return (
      <div className="text-center" style={{ padding: 50 }}>
        <p>Loading...</p>
      </div>
    );
  }

  const boardWidth = board.width * tileSize;
  const playerCnt = players.length;
  const you = (player: Player) =>
    player.userId === userId ? 'You' : (names.get(player._id) ?? player.name);
  // The card panel's words, on the robot itself: whose it is and how hurt, without a look away.
  const robotTitle = (player: Player) =>
    `${you(player)} · ${player.lives <= 0 ? 'unrepairable' : `${player.damage * 10}% damaged`}`;

  // A game ends inside the checkpoints phase and the game-over write leaves `playPhase`
  // there, so without the `gameEnded` check a finished game fired on every page load.
  const shooters =
    !gameEnded && game.playPhase === GameState.PLAY_PHASE.CHECKPOINTS
      ? players.filter(firesThisRound)
      : [];

  // The pickers show for the player whose robot is re-entering, and only in the two
  // phases that have something to pick. The server clears `selectOptions` to null while
  // it picks the next robot to respawn; the options for that robot land in a later write.
  const choosing =
    game.respawnPhase === GameState.RESPAWN_PHASE.CHOOSE_POSITION
      ? 'position'
      : game.respawnPhase === GameState.RESPAWN_PHASE.CHOOSE_DIRECTION
        ? 'direction'
        : undefined;
  const options =
    choosing !== undefined && game.respawnUserId === userId ? (game.selectOptions ?? []) : [];

  const announceCard =
    game.playPhase === GameState.PLAY_PHASE.MOVE_BOTS && game.announceCard
      ? game.announceCard
      : null;
  const announcer = announceCard && players.find((p) => p._id === announceCard.playerId);
  // A card id off the deck: this already throws today, as the template's helper did.
  // The game's own deck, not the live seat count — see the note on `deckSize` in
  // collections/games.ts. The fallback covers a game started before that field existed.
  const deckSize = game.deckSize ?? CardLogic.deckSizeFor(playerCnt);
  const announceType = announceCard && CardLogic.cardType(announceCard.cardId, deckSize)!.name;

  // A 409 is a second click that landed after the first answer moved the game on: nothing
  // went wrong, so nothing to tell.
  const reportRefusal = (error: Meteor.Error) => {
    if (error.error !== 409) modalAlert(error.reason);
  };
  const onChoosePosition = (x: number, y: number) =>
    selectRespawnPosition({ gameId: game._id, x, y }).catch(reportRefusal);
  const onChooseDirection = (direction: number) =>
    selectRespawnDirection({ gameId: game._id, direction }).catch(reportRefusal);

  return (
    <div>
      <div ref={spaceRef} className="board-space" aria-hidden="true" />
      {gameEnded ? (
        // The notice takes the strip's place and its box, so the board under it stays put:
        // a finished game can still be looked at, as the template had it. The card panel's
        // heading already says "Game over".
        <div className={STRIP_BOX} style={{ width: `${boardWidth}px` }}>
          <h3 className={WINNER}>
            <UserName userId={game.winnerUserId} name={game.winner ?? ''} /> has won the game!
          </h3>
          <FitButton fit={fit} onToggle={toggleFit} />
        </div>
      ) : (
        // `announce-bar` is contract: the browser journey reads its chips. The strip is as
        // wide as the board under it, and stays up, unlit, while the players program, so the
        // board does not drop when a register starts.
        <div className={STRIP} style={{ width: `${boardWidth}px` }}>
          <div className="flex min-w-0 flex-1 gap-1.5 @min-[440px]:gap-2.5">
            <ChipRow
              chips={game.announce ? registerChips(game) : unlit(registerChips(game))}
              label="Registers"
              className="flex-none"
              chipClassName={REGISTER_CHIP}
            />
            <ChipRow
              chips={game.announce ? playPhaseChips(game) : unlit(playPhaseChips(game))}
              label="Play phases"
              className="min-w-0 flex-1"
              chipClassName={PHASE_CHIP}
            />
          </div>
          <FitButton fit={fit} onToggle={toggleFit} />
        </div>
      )}
      {/* `#board` is contract: the browser journey checks its position and `--tile-size`. */}
      <div id="board" ref={boardRef}>
        <Tiles rows={board.tiles} showStart={false} />
        {board.missing ? (
          // Over the tile rows only: the parking row below is `--tile-size` tall.
          <div className={MISSING} role="status">
            <div className={MISSING_CARD}>
              <h3 className="mt-0 mb-2 text-xl">Board not available</h3>
              <p className="m-0 text-sm text-white/78">
                “{board.name}” is not in the catalog.
                <br />
                You can still read the chat, leave, or cancel the game.
              </p>
            </div>
          </div>
        ) : null}
        {/* The parking row's floor; game.css draws it. Before the robots, so they sit on it. */}
        <div className="scrapyard" aria-hidden="true" />
        <br />
        {players
          .filter((player) => player.lives > 0)
          .map((player) => (
            <div
              key={player._id}
              className={`marker m${player.robotId}`}
              // `start` is written when the game starts, before a board can be on screen.
              style={at(position(tileSize, player.start!.x, player.start!.y))}
            >
              <img
                // Written with `start`, when the game starts.
                src={markerSrc(player.robotId!)}
                alt={`respawn location ( ${you(player)} )`}
                draggable={false}
              />
            </div>
          ))}
        {players.map((player) => (
          // `robot` and `r<robotId>` are contract: the browser journey waits for `.robot.r0`.
          <div
            key={player._id}
            ref={(el) => {
              if (el) robotEls.current.set(player._id, el);
              else robotEls.current.delete(player._id);
            }}
            className={`robot r${player.robotId}${player.lives <= 0 ? ' eliminated' : ''}`}
            title={robotTitle(player)}
            style={at(position(tileSize, player.position.x, player.position.y))}
          >
            {/* Powered down is a picture of its own, so its symbol turns with the robot. */}
            <img
              // Written when the game starts, or when a late seat is taken: before a robot is drawn.
              src={robotSrc(player.robotId!, {
                off: player.isPoweredDown(),
                shape: robotShapeFor(game.robotShape, preferredShapes.get(player._id)),
              })}
              alt={you(player)}
              style={{ transform: `rotate(${(player.direction ?? 0) * 90}deg)` }}
              draggable={false}
            />
          </div>
        ))}
        {shooters.map((player, i) => (
          <Laser
            key={player._id}
            index={i}
            x={player.position.x}
            y={player.position.y}
            // Set when the game starts, before a robot can be on the board.
            direction={player.direction!}
            shotDistance={player.shotDistance}
            tileSize={tileSize}
          />
        ))}
        {options.map((option) => (
          <RespawnOption
            key={`${option.x},${option.y},${option.dir ?? ''}`}
            tileSize={tileSize}
            x={option.x}
            y={option.y}
            dir={option.dir}
            choosing={choosing!}
            onChoose={() =>
              choosing === 'position'
                ? onChoosePosition(option.x, option.y)
                : // The schema makes `dir` optional because the position round has none;
                  // the direction round always writes it.
                  onChooseDirection(option.dir!)
            }
          />
        ))}
        {announceCard && announcer && !announcer.needsRespawn && (
          // `#board .gamecard.fadeInAndOut` is contract: the browser journey asserts a
          // running animation on it. Centred over the robot, one tile wide.
          <div
            className={`gamecard fadeInAndOut ${announceType} played announce-move`}
            style={{
              ...at(
                position(tileSize, announcer.position.x, announcer.position.y, 0, -tileSize / 2)
              ),
              width: `${tileSize}px`,
            }}
            role="img"
            aria-label={`${you(announcer)}: ${announceType!.replace(/-/g, ' ')}, priority ${CardLogic.priority(announceCard.cardId)}`}
          />
        )}
      </div>
    </div>
  );
}

// @vitest-environment jsdom
// The board in play. jsdom does no layout and has no Web Animations, so `.board-space`
// gets a width and a height and every element an `animate`/`getAnimations` pair — the one input the
// geometry hangs off, and the two calls the glide and the lasers make. The inert
// `useTracker`/`useFind` stubs read the collections once per render, so a test that moves
// a robot re-renders the board itself.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import {
  Board,
  laserGeometry,
  playPhaseChips,
  registerChips,
} from '../../client/views/board/Board.tsx';
import { modalAlert } from '../../client/helper/modalDialogs.ts';
import { GameLogic } from '../../both/gamelogic.ts';
import { GameState } from '../../both/gamestate.ts';
import { Games } from '../../collections/games.ts';
import { Players } from '../../collections/players.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, resetFakeCollections } from '../setup.js';
import { renderAt, resetRouter, setRoute } from '../helpers/router.tsx';

const TURN_RIGHT = 6;
// The default board is 12 tiles wide, so a 600px board is 50px tiles.
const BOARD_PX = 600;
const TILE = 50;
const DOUBLE = 'around_the_world';

type Overrides = Record<string, unknown>;

// What jsdom lacks. `animate` records its calls; `getAnimations` answers from a per-element
// list a test can fill to stand for a glide still in flight.
const animate = vi.fn();
const inFlight = new WeakMap<Element, Animation[]>();
let boardWidth = BOARD_PX;
let spaceHeight = 0;
// The observers' callbacks, for a test to call as the browser does when the box changes.
let resized: (() => void)[] = [];

beforeEach(async () => {
  resetFakeCollections();
  resetRouter();
  await loginAs('me');
  boardWidth = BOARD_PX;
  spaceHeight = 0;
  resized = [];
  localStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {}
    }
  );
  animate.mockReset();
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.className === 'board-space' ? boardWidth : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.className === 'board-space' ? spaceHeight : 0;
    },
  });
  Element.prototype.animate = function (this: Element, ...args: unknown[]) {
    animate(this, ...args);
    return { cancel() {} } as unknown as Animation;
  };
  Element.prototype.getAnimations = function (this: Element) {
    return inFlight.get(this) ?? [];
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A started game with the caller's robot on it, routed the way FlowRouter would have it. */
async function openBoard({
  game: gameOverrides = {},
  player: playerOverrides = {},
}: { game?: Overrides; player?: Overrides } = {}) {
  // The fixtures read the document straight back, so there is always one.
  const game = (await insertGame(gameOverrides))!;
  const player = (await insertPlayer(game._id, {
    userId: 'me',
    name: 'me',
    robotId: '0',
    start: { x: 1, y: 2 },
    ...playerOverrides,
  }))!;
  setRoute(`/board/${game._id}`);
  return { game, player };
}

const board = () => document.getElementById('board')!;
const robot = (id = '0') => document.querySelector<HTMLElement>(`.robot.r${id}`)!;
const chips = (label: string) =>
  [...screen.getByRole('list', { name: label }).querySelectorAll('li')].map((li) => ({
    name: li.querySelector('.sr-only')!.textContent,
    state: li.dataset.state,
  }));

describe('the page', () => {
  it('says it is loading while the route points at no game', () => {
    renderAt(<Board />);

    expect(screen.getByText('Loading...')).toBeVisible();
    expect(document.getElementById('board')).toBeNull();
  });

  it('draws the game board as tiles', async () => {
    const { game } = await openBoard();

    renderAt(<Board />);

    const tiles = game.board();
    expect(board().querySelectorAll('span.tile')).toHaveLength(tiles.width * tiles.height);
    expect(board().querySelector('img[src="/pieces/start.svg"]')).toBeNull();

    // Nothing on the board is meant to be dragged, and an `<img>` is draggable by
    // default — dragging one lifts a ghost image out of the window and looks like a bug.
    // React renders the attribute as the string 'false'. The filter is so that a failure
    // names the offending image rather than reporting a count.
    const images = [...board().querySelectorAll('img')];
    expect(images.length).toBeGreaterThan(0);
    expect(
      images.filter((img) => img.getAttribute('draggable') !== 'false').map((img) => img.src)
    ).toEqual([]);
  });

  it('draws a pit and a caption for a board name it cannot build', async () => {
    await openBoard({ game: { boardName: 'gone_board' } });

    renderAt(<Board />);

    const tiles = [...board().querySelectorAll<HTMLElement>('span.tile')];
    expect(tiles).toHaveLength(12 * 16);
    expect(tiles.filter((t) => t.style.backgroundImage.includes('void-full'))).toHaveLength(140);
    const caption = board().querySelector('.board-missing')!;
    expect(caption).toHaveTextContent('Board not available');
    expect(caption).toHaveTextContent('“gone_board” is not in the catalog.');
  });

  it('draws the real board for a hidden name', async () => {
    await openBoard({ game: { boardName: 'test' } });

    renderAt(<Board />);

    expect(board().querySelectorAll('span.tile')).toHaveLength(4 * 5);
    expect(board().querySelector('.board-missing')).toBeNull();
  });

  it('draws the scrapyard strip under the tiles, beneath the robots', async () => {
    await openBoard();

    renderAt(<Board />);

    const strips = board().querySelectorAll('.scrapyard');
    expect(strips).toHaveLength(1);
    // The strip and the robots are all absolutely positioned, so document order is paint
    // order: the strip has to come first to lie under them.
    expect(
      strips[0].compareDocumentPosition(robot()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});

describe('tile geometry', () => {
  it('divides the measured width across the columns and pins the board to it', async () => {
    const { game } = await openBoard();
    boardWidth = game.board().width * 32;

    renderAt(<Board />);

    expect(board().style.getPropertyValue('--tile-size')).toBe('32px');
    expect(board().style.width).toBe(`${game.board().width * 32}px`);
    // One tile row more than the tiles: the parking row under the board.
    expect(board().style.height).toBe(`${(game.board().height + 1) * 32}px`);
  });

  it('positions everything on the board from that tile size', async () => {
    await openBoard({ player: { position: { x: 3, y: 4 } } });

    renderAt(<Board />);

    expect(robot().style.left).toBe(`${3 * TILE}px`);
    expect(robot().style.top).toBe(`${4 * TILE}px`);
  });

  it('re-measures at once when its room changes', async () => {
    const { game } = await openBoard();
    renderAt(<Board />);
    expect(board().style.getPropertyValue('--tile-size')).toBe('50px');

    boardWidth = game.board().width * 40;
    act(() => resized.forEach((callback) => callback()));

    expect(board().style.getPropertyValue('--tile-size')).toBe('40px');
    expect(robot().style.left).toBe('0px');
  });

  it('starts fitted to the height, switches, and remembers the choice', async () => {
    const user = userEvent.setup();
    const { game } = await openBoard();
    spaceHeight = (game.board().height + 1) * 30;
    const { unmount } = renderAt(<Board />);
    expect(board().style.getPropertyValue('--tile-size')).toBe('30px');
    expect(board().style.height).toBe(`${spaceHeight}px`);

    await user.click(screen.getByRole('button', { name: 'Fit board to width' }));
    expect(board().style.getPropertyValue('--tile-size')).toBe('50px');

    unmount();
    renderAt(<Board />);
    expect(board().style.getPropertyValue('--tile-size')).toBe('50px');

    await user.click(screen.getByRole('button', { name: 'Fit board to height' }));
    expect(board().style.getPropertyValue('--tile-size')).toBe('30px');
  });

  it('starts a double board fitted to the width, with a choice of its own', async () => {
    localStorage.setItem('boardFit', 'height');
    const { game } = await openBoard({ game: { boardName: DOUBLE } });
    spaceHeight = (game.board().height + 1) * 20;

    renderAt(<Board />);

    expect(board().style.getPropertyValue('--tile-size')).toBe('50px');
    await userEvent.click(screen.getByRole('button', { name: 'Fit board to height' }));
    expect(board().style.getPropertyValue('--tile-size')).toBe('20px');
    expect(localStorage.getItem('boardFitDouble')).toBe('height');
  });

  it('hands the right column its height', async () => {
    const { game } = await openBoard();
    const rows = game.board().height + 1;
    spaceHeight = rows * 30;
    renderAt(
      <div className="board-page">
        <Board />
      </div>
    );
    const column = () =>
      document.querySelector<HTMLElement>('.board-page')!.style.getPropertyValue('--column-height');
    expect(column()).toBe(`${rows * 30}px`);

    // A tall window: the board stops at the width, and the column takes the rest of the room.
    spaceHeight = 2000;
    act(() => resized.forEach((callback) => callback()));
    expect(column()).toBe('2000px');
  });
});

describe('robots', () => {
  it('places each robot on its tile and names the caller "You"', async () => {
    const { game } = await openBoard({ player: { position: { x: 3, y: 4 } } });
    await insertPlayer(game._id, {
      userId: 'them',
      name: 'them',
      robotId: '1',
      position: { x: 0, y: 0 },
      start: { x: 0, y: 0 },
    });

    renderAt(<Board />);

    expect(robot('0')).toHaveStyle({ left: '150px', top: '200px' });
    expect(robot('0').querySelector('img')).toHaveAttribute('src', '/robots/plow/robot_0.svg');
    expect(screen.getByAltText('You')).toBeInTheDocument();
    expect(screen.getByAltText('them')).toBeInTheDocument();
  });

  it('turns the robot to face its direction', async () => {
    await openBoard({ player: { direction: GameLogic.LEFT } });

    renderAt(<Board />);

    expect(robot().querySelector('img')!.style.transform).toBe('rotate(270deg)');
  });

  it('dims an eliminated robot', async () => {
    await openBoard({ player: { lives: 0 } });

    renderAt(<Board />);

    expect(robot()).toHaveClass('eliminated');
  });

  it('names a robot and its damage on hover, in the words of the card panel', async () => {
    const { game } = await openBoard({ player: { damage: 3 } });
    await insertPlayer(game._id, {
      userId: 'them',
      name: 'them',
      robotId: '1',
      start: { x: 2, y: 2 },
      damage: 0,
    });
    await insertPlayer(game._id, {
      userId: 'gone',
      name: 'gone',
      robotId: '2',
      start: { x: 3, y: 2 },
      lives: 0,
    });

    renderAt(<Board />);

    expect(robot('0')).toHaveAttribute('title', 'You · 30% damaged');
    expect(robot('1')).toHaveAttribute('title', 'them · 0% damaged');
    expect(robot('2')).toHaveAttribute('title', 'gone · unrepairable');
  });

  // The powered-down robot is a picture of its own, not an overlay on the running one.
  it('draws a powered-down robot with its powered-down picture', async () => {
    await openBoard({ player: { powerState: GameLogic.OFF } });

    renderAt(<Board />);

    expect(robot().querySelectorAll('img')).toHaveLength(1);
    expect(robot().querySelector('img')).toHaveAttribute('src', '/robots/plow/robot_0_off.svg');
  });

  it('draws a running robot with its own picture', async () => {
    await openBoard();

    renderAt(<Board />);

    expect(robot().querySelectorAll('img')).toHaveLength(1);
    expect(robot().querySelector('img')).toHaveAttribute('src', '/robots/plow/robot_0.svg');
  });
});

// Read live from each account, as the name is; nothing about the shape is on a player's row.
describe('robot shapes', () => {
  const src = (id: string) => robot(id).querySelector('img')!.getAttribute('src');

  /** The caller prefers Dart, `them` prefers Drop, and `plain` has no preference. */
  async function openMixedBoard(game: Overrides = {}) {
    await Meteor.users.updateAsync('me', { $set: { 'profile.robotShape': 'dart' } });
    await Meteor.users.insertAsync({ _id: 'them', profile: { name: 'them', robotShape: 'drop' } });
    await Meteor.users.insertAsync({ _id: 'plain', profile: { name: 'plain' } });
    const opened = await openBoard({ game });
    await insertPlayer(opened.game._id, {
      userId: 'them',
      name: 'them',
      robotId: '1',
      start: { x: 2, y: 2 },
    });
    await insertPlayer(opened.game._id, {
      userId: 'plain',
      name: 'plain',
      robotId: '2',
      start: { x: 3, y: 2 },
    });
    return opened.game;
  }

  it("draws every robot in the game's shape, over its account's", async () => {
    await openMixedBoard({ robotShape: 'rover' });

    renderAt(<Board />);

    expect(src('0')).toBe('/robots/rover/robot_0.svg');
    expect(src('1')).toBe('/robots/rover/robot_1.svg');
    expect(src('2')).toBe('/robots/rover/robot_2.svg');
  });

  it("draws each robot in its account's shape when the game sets none, Plow for none", async () => {
    await openMixedBoard();

    renderAt(<Board />);

    expect(src('0')).toBe('/robots/dart/robot_0.svg');
    expect(src('1')).toBe('/robots/drop/robot_1.svg');
    expect(src('2')).toBe('/robots/plow/robot_2.svg');
  });

  it('passes over a shape it does not know, at either place', async () => {
    const game = await openMixedBoard({ robotShape: 'tank' });
    await Meteor.users.insertAsync({ _id: 'odd', profile: { name: 'odd', robotShape: 'tank' } });
    await insertPlayer(game._id, {
      userId: 'odd',
      name: 'odd',
      robotId: '3',
      start: { x: 4, y: 2 },
    });

    renderAt(<Board />);

    expect(src('0')).toBe('/robots/dart/robot_0.svg');
    expect(src('1')).toBe('/robots/drop/robot_1.svg');
    expect(src('3')).toBe('/robots/plow/robot_3.svg');
  });

  it('draws Plow for a robot whose account is gone, or not in the feed', async () => {
    const { game } = await openBoard();
    await insertPlayer(game._id, {
      userId: 'deleted',
      name: 'deleted',
      robotId: '1',
      start: { x: 2, y: 2 },
    });

    renderAt(<Board />);

    expect(src('0')).toBe('/robots/plow/robot_0.svg');
    expect(src('1')).toBe('/robots/plow/robot_1.svg');
  });

  it("draws a powered-down robot with its own shape's powered-down picture", async () => {
    await Meteor.users.updateAsync('me', { $set: { 'profile.robotShape': 'dart' } });
    await openBoard({ player: { powerState: GameLogic.OFF } });

    renderAt(<Board />);

    expect(src('0')).toBe('/robots/dart/robot_0_off.svg');
  });
});

describe('the glide', () => {
  it('only places the robot on the first render', async () => {
    await openBoard();

    renderAt(<Board />);

    expect(animate).not.toHaveBeenCalled();
  });

  it('plays a three-tile move as one glide of three tiles', async () => {
    const { player } = await openBoard({ player: { position: { x: 0, y: 0 } } });
    const { rerender } = renderAt(<Board />);

    await Players.updateAsync(player._id, { $set: { position: { x: 3, y: 0 } } });
    rerender(<Board />);

    expect(animate).toHaveBeenCalledTimes(1);
    // The robot stands on its new tile at once; the transform carries it there.
    expect(animate).toHaveBeenCalledWith(
      robot(),
      [{ transform: 'translate(-150px, 0px)' }, { transform: 'translate(0px, 0px)' }],
      { duration: 3 * GameLogic.MS_PER_TILE }
    );
    expect(robot().style.left).toBe('150px');
  });

  it('starts a new glide from where the robot is visible when one is still in flight', async () => {
    const { player } = await openBoard({ player: { position: { x: 0, y: 0 } } });
    const { rerender } = renderAt(<Board />);

    await Players.updateAsync(player._id, { $set: { position: { x: 1, y: 0 } } });
    rerender(<Board />);
    // Midway through the first glide: the box stands at 50px, shifted back 25px to 25px.
    const cancel = vi.fn();
    inFlight.set(robot(), [{ cancel } as unknown as Animation]);
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      transform: 'matrix(1, 0, 0, 1, -25, 0)',
    } as CSSStyleDeclaration);

    await Players.updateAsync(player._id, { $set: { position: { x: 3, y: 0 } } });
    rerender(<Board />);

    expect(cancel).toHaveBeenCalled();
    expect(animate).toHaveBeenLastCalledWith(
      robot(),
      [{ transform: 'translate(-125px, 0px)' }, { transform: 'translate(0px, 0px)' }],
      { duration: 2.5 * GameLogic.MS_PER_TILE }
    );
  });

  it('does not glide a robot whose document changed without moving', async () => {
    const { player } = await openBoard();
    const { rerender } = renderAt(<Board />);

    await Players.updateAsync(player._id, { $set: { damage: 2 } });
    rerender(<Board />);

    expect(animate).not.toHaveBeenCalled();
  });
});

describe('respawn markers', () => {
  it('places a marker on each living robot’s archive position', async () => {
    await openBoard({ player: { start: { x: 1, y: 2 } } });

    renderAt(<Board />);

    const marker = document.querySelector<HTMLElement>('.marker.m0')!;
    expect(marker).toHaveStyle({ left: '50px', top: '100px' });
    expect(marker.querySelector('img')).toHaveAttribute('src', '/robots/marker_0.svg');
    expect(screen.getByAltText('respawn location ( You )')).toBeInTheDocument();
  });

  it('drops the marker for an eliminated robot', async () => {
    await openBoard({ player: { lives: 0 } });

    renderAt(<Board />);

    expect(document.querySelector('.marker')).toBeNull();
  });
});

describe('laser geometry', () => {
  const shooter = (direction: number, shotDistance = 3) => ({
    position: { x: 2, y: 2 },
    direction,
    shotDistance,
  });

  it('draws a vertical hairline from the top edge for a robot facing up', () => {
    const { style, extend, retract, duration } = laserGeometry(shooter(GameLogic.UP), 60);

    // 60 / 15 = 4 wide, centred at (60 - 4) / 2 = 28 in; five pixels down from the edge.
    expect(style).toEqual({ width: '4px', height: '0px', left: '148px', top: '125px' });
    // Extends 180px upward, so its top moves by 180 - 5 = 175.
    expect(extend).toEqual({ height: '180px', top: '-50px' });
    expect(retract).toEqual({ height: '0px' });
    expect(duration).toBe(3 * 26);
  });

  it('draws a horizontal hairline from the right edge for a robot facing right', () => {
    const { style, extend, retract } = laserGeometry(shooter(GameLogic.RIGHT, 2), 60);

    expect(style).toEqual({ height: '4px', width: '0px', left: '175px', top: '148px' });
    expect(extend).toEqual({ width: '120px' });
    expect(retract).toEqual({ width: '0px', left: '290px' });
  });

  it('retracts a downward beam from its far end', () => {
    const { style, extend, retract } = laserGeometry(shooter(GameLogic.DOWN, 1), 60);

    expect(style.top).toBe('175px');
    expect(extend).toEqual({ height: '60px' });
    expect(retract).toEqual({ height: '0px', top: '230px' });
  });

  it('extends a leftward beam by moving its left edge', () => {
    const { style, extend, retract } = laserGeometry(shooter(GameLogic.LEFT, 1), 60);

    expect(style.left).toBe('125px');
    expect(extend).toEqual({ width: '60px', left: '70px' });
    expect(retract).toEqual({ width: '0px' });
  });
});

describe('lasers', () => {
  const checkpoints = { playPhase: GameState.PLAY_PHASE.CHECKPOINTS };

  it('draws no beams outside the checkpoints phase', async () => {
    await openBoard({
      game: { playPhase: GameState.PLAY_PHASE.LASERS },
      player: { shots: [{ direction: GameLogic.UP, distance: 3 }] },
    });

    renderAt(<Board />);

    expect(document.querySelector('.laser')).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it('fires one beam per shot during the checkpoints phase, then retracts it', async () => {
    vi.useFakeTimers();
    const { game } = await openBoard({
      game: checkpoints,
      player: {
        direction: GameLogic.UP,
        position: { x: 1, y: 1 },
        shots: [{ direction: GameLogic.UP, distance: 3 }],
      },
    });
    await insertPlayer(game._id, {
      userId: 'them',
      robotId: '1',
      direction: GameLogic.RIGHT,
      position: { x: 4, y: 4 },
      start: { x: 4, y: 4 },
      shots: [{ direction: GameLogic.RIGHT, distance: 1 }],
    });

    renderAt(<Board />);

    const beams = document.querySelectorAll<HTMLElement>('.laser');
    expect(beams).toHaveLength(2);
    expect(beams[0]).toHaveClass('l0');
    expect(beams[1]).toHaveClass('l1');
    // A vertical beam: the hairline is its width, and its height grows from nothing.
    expect(beams[0]).toHaveStyle({ width: '3px', height: '0px' });
    expect(animate).toHaveBeenCalledTimes(2);
    expect(animate).toHaveBeenCalledWith(beams[0], [{}, { height: '150px', top: '-90px' }], {
      duration: 78,
      fill: 'forwards',
    });

    // The retract follows a seventh of the extend in.
    act(() => vi.advanceTimersByTime(78 / 7 + 1));
    expect(animate).toHaveBeenCalledTimes(4);
    expect(animate).toHaveBeenCalledWith(beams[0], [{}, { height: '0px' }], {
      duration: 78,
      fill: 'forwards',
    });
  });

  // A rear-firing laser is a second shot from the same robot: each is drawn on its own,
  // in its own direction and to its own length.
  it('draws a beam for every shot a robot fired, each its own way', async () => {
    await openBoard({
      game: checkpoints,
      player: {
        direction: GameLogic.RIGHT,
        position: { x: 3, y: 0 },
        shots: [
          { direction: GameLogic.RIGHT, distance: 1 },
          { direction: GameLogic.LEFT, distance: 3 },
        ],
      },
    });

    renderAt(<Board />);

    const beams = document.querySelectorAll<HTMLElement>('.laser');
    expect(beams).toHaveLength(2);
    // Forward: horizontal, one tile long. Backward: horizontal, three tiles, drawn by
    // moving its left edge.
    expect(animate).toHaveBeenCalledWith(
      beams[0],
      [{}, expect.objectContaining({ width: '50px' })],
      expect.anything()
    );
    expect(animate).toHaveBeenCalledWith(
      beams[1],
      [{}, expect.objectContaining({ width: '150px', left: expect.any(String) })],
      expect.anything()
    );
  });

  // The game ends inside the checkpoints phase and the game-over write leaves `playPhase`
  // there, so a finished game used to fire on every page load.
  it('draws no beams once the game is over', async () => {
    await openBoard({
      game: { ...checkpoints, gamePhase: GameState.PHASE.ENDED, winner: 'them' },
      player: {
        direction: GameLogic.UP,
        position: { x: 1, y: 1 },
        shots: [{ direction: GameLogic.UP, distance: 3 }],
      },
    });

    renderAt(<Board />);

    expect(document.querySelector('.laser')).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it('skips powered-down and destroyed robots', async () => {
    const { game } = await openBoard({
      game: checkpoints,
      player: { powerState: GameLogic.OFF, shots: [{ direction: GameLogic.UP, distance: 2 }] },
    });
    await insertPlayer(game._id, {
      userId: 'x',
      robotId: '1',
      needsRespawn: true,
      shots: [{ direction: GameLogic.UP, distance: 2 }],
      start: { x: 0, y: 0 },
    });

    renderAt(<Board />);

    expect(document.querySelector('.laser')).toBeNull();
  });

  // The server flips the phase to CHECKPOINTS and then writes each robot's shots as it
  // fires, so the phase's first render can carry none at all.
  it('draws nothing for a robot whose shots have not been written yet', async () => {
    const { player } = await openBoard({
      game: checkpoints,
      player: { direction: GameLogic.UP, position: { x: 1, y: 1 }, shots: undefined },
    });
    const { rerender } = renderAt(<Board />);
    expect(document.querySelector('.laser')).toBeNull();
    expect(animate).not.toHaveBeenCalled();

    await Players.updateAsync(player._id, {
      $set: { shots: [{ direction: GameLogic.UP, distance: 2 }] },
    });
    rerender(<Board />);

    expect(document.querySelectorAll('.laser')).toHaveLength(1);
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it('fires once per volley, not once per render', async () => {
    const { player } = await openBoard({
      game: checkpoints,
      player: {
        direction: GameLogic.UP,
        position: { x: 1, y: 1 },
        shots: [{ direction: GameLogic.UP, distance: 3 }],
      },
    });
    const { rerender } = renderAt(<Board />);
    expect(animate).toHaveBeenCalledTimes(1);

    // A checkpoint reached during the phase changes the document but not the beam.
    await Players.updateAsync(player._id, { $set: { visited_checkpoints: 1 } });
    rerender(<Board />);

    expect(animate).toHaveBeenCalledTimes(1);
  });
});

describe('the announce strip', () => {
  // Up the whole game, so the board under it never drops when a register starts.
  it('stays up, every chip unlit, while the players program, and lights up to play', async () => {
    const { game } = await openBoard({
      game: { announce: false, playPhaseCount: 3, playPhase: GameState.PLAY_PHASE.LASERS },
    });
    const { rerender } = renderAt(<Board />);
    expect(document.querySelector('.announce-bar')).toBeVisible();
    const states = () => [...chips('Registers'), ...chips('Play phases')].map((c) => c.state);
    expect(new Set(states())).toEqual(new Set(['pending']));
    expect(document.querySelector('[aria-current="step"]')).toBeNull();

    await Games.updateAsync(game._id, { $set: { announce: true } });
    rerender(<Board />);

    expect(document.querySelector('[aria-current="step"]')).toHaveTextContent('register 3');
    expect(states()).toContain('done');
  });

  it('is as wide as the board', async () => {
    const { game } = await openBoard({ game: { announce: true } });

    renderAt(<Board />);

    expect(document.querySelector<HTMLElement>('.announce-bar')!.style.width).toBe(
      `${game.board().width * TILE}px`
    );
  });

  it('marks the registers done, active and pending', async () => {
    await openBoard({ game: { announce: true, playPhaseCount: 3 } });

    renderAt(<Board />);

    expect(chips('Registers')).toEqual([
      { name: 'register 1, done', state: 'done' },
      { name: 'register 2, done', state: 'done' },
      { name: 'register 3', state: 'active' },
      { name: 'register 4', state: 'pending' },
      { name: 'register 5', state: 'pending' },
    ]);
    expect(document.querySelector('[aria-current="step"]')).toHaveTextContent('register 3');
  });

  // Which of the two shows is a container query's business, which jsdom does not run.
  it('carries a short and a longer label, hidden from a screen reader', async () => {
    await openBoard({ game: { announce: true } });

    renderAt(<Board />);

    const labels = (list: string) =>
      [...screen.getByRole('list', { name: list }).querySelectorAll('li')].map((li) =>
        [...li.querySelectorAll('[aria-hidden="true"]')].map((label) => label.textContent)
      );
    expect(labels('Registers')).toEqual([1, 2, 3, 4, 5].map((n) => [`${n}`, `reg ${n}`]));
    expect(labels('Play phases')).toEqual([
      ['bots', 'move bots'],
      ['board', 'move board'],
      ['lasers', 'fire lasers'],
      ['checks', 'checkpoints'],
    ]);
  });

  it('walks the play phases, marking everything before the current one done', async () => {
    await openBoard({ game: { announce: true, playPhase: GameState.PLAY_PHASE.LASERS } });

    renderAt(<Board />);

    expect(chips('Play phases').map((chip) => [chip.name, chip.state])).toEqual([
      ['move bots, done', 'done'],
      ['move board, done', 'done'],
      ['fire lasers', 'active'],
      ['checkpoints', 'pending'],
    ]);
  });

  it('marks every play phase done once the register is past them', async () => {
    const { game } = await openBoard({ game: { playPhase: GameState.PLAY_PHASE.REPAIRS } });

    expect(playPhaseChips(game).every((chip) => chip.state === 'done')).toBe(true);
    expect(registerChips({ ...game, playPhaseCount: 1 } as typeof game)[0].state).toBe('active');
  });
});

describe('the announced card', () => {
  const card = () => document.querySelector<HTMLElement>('#board .gamecard.fadeInAndOut');

  it('shows the card being played, one tile wide and lifted half a tile over the robot', async () => {
    const { player } = await openBoard({
      game: {
        playPhase: GameState.PLAY_PHASE.MOVE_BOTS,
        announceCard: { cardId: TURN_RIGHT, playerId: 'later' },
      },
      player: { position: { x: 2, y: 3 } },
    });
    await Games.updateAsync((await Games.findOneAsync())!._id, {
      $set: { announceCard: { cardId: TURN_RIGHT, playerId: player._id } },
    });

    renderAt(<Board />);

    expect(card()).toHaveClass('gamecard', 'fadeInAndOut', 'turn-right', 'played', 'announce-move');
    expect(card()).toHaveStyle({ left: '100px', top: '125px', width: '50px' });
    expect(card()).toHaveAccessibleName('You: turn right, priority 70');
  });

  it('announces only while bots are moving', async () => {
    const { game, player } = await openBoard({
      game: {
        playPhase: GameState.PLAY_PHASE.LASERS,
        announceCard: { cardId: TURN_RIGHT, playerId: 'later' },
      },
    });
    await Games.updateAsync(game._id, {
      $set: { announceCard: { cardId: TURN_RIGHT, playerId: player._id } },
    });

    renderAt(<Board />);

    expect(card()).toBeNull();
  });

  it('announces nothing for a robot waiting to respawn, or when no card is in flight', async () => {
    const { game, player } = await openBoard({
      game: { playPhase: GameState.PLAY_PHASE.MOVE_BOTS },
      player: { needsRespawn: true },
    });
    const { rerender } = renderAt(<Board />);
    expect(card()).toBeNull();

    await Games.updateAsync(game._id, {
      $set: { announceCard: { cardId: TURN_RIGHT, playerId: player._id } },
    });
    rerender(<Board />);

    expect(card()).toBeNull();
  });
});

describe('respawn choices', () => {
  const respawn = (phase: string, options: unknown, respawnUserId = 'me') => ({
    gamePhase: GameState.PHASE.RESPAWN,
    respawnPhase: phase,
    respawnUserId,
    selectOptions: options,
  });
  const positions = () => document.querySelectorAll<HTMLElement>('#board .position-select');
  const directions = () => document.querySelectorAll<HTMLElement>('#board .direction-select');

  it('offers the starting positions to the player who is respawning', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await openBoard({
      game: respawn(GameState.RESPAWN_PHASE.CHOOSE_POSITION, [
        { x: 1, y: 1 },
        { x: 2, y: 1 },
      ]),
    });
    renderAt(<Board />);

    expect(positions()).toHaveLength(2);
    expect(positions()[0]).toHaveStyle({ left: '50px', top: '50px' });
    expect(positions()[0]).toHaveAttribute('title', 'choose a starting position');

    await userEvent.click(screen.getByRole('button', { name: 'Start at column 3, row 2' }));

    // Numbers, as the method's schema demands; the template read strings off `dataset`.
    expect(call).toHaveBeenCalledWith('selectRespawnPosition', { gameId: game._id, x: 2, y: 1 });
  });

  it('offers the directions in the second round, from the keyboard too', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const { game } = await openBoard({
      game: respawn(GameState.RESPAWN_PHASE.CHOOSE_DIRECTION, [
        { x: 1, y: 1, dir: GameLogic.UP },
        { x: 1, y: 1, dir: GameLogic.LEFT },
      ]),
    });
    renderAt(<Board />);

    expect(directions()).toHaveLength(2);
    expect(positions()).toHaveLength(0);
    expect(directions()[1]).toHaveAttribute('title', 'choose the direction you want to face');

    screen.getByRole('button', { name: 'Face left' }).focus();
    await userEvent.keyboard('{Enter}');

    expect(call).toHaveBeenCalledWith('selectRespawnDirection', {
      gameId: game._id,
      direction: GameLogic.LEFT,
    });
  });

  it('reports a refused choice through the modal', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason: 'Game/Player not found! g' });
    await openBoard({
      game: respawn(GameState.RESPAWN_PHASE.CHOOSE_POSITION, [{ x: 1, y: 1 }]),
    });
    renderAt(<Board />);

    await userEvent.click(positions()[0]);

    await vi.waitFor(() => expect(modalAlert).toHaveBeenCalledWith('Game/Player not found! g'));
  });

  // The server's 409: the first click's answer already moved the game on.
  it.each([
    ['position', GameState.RESPAWN_PHASE.CHOOSE_POSITION, [{ x: 1, y: 1 }]],
    ['direction', GameState.RESPAWN_PHASE.CHOOSE_DIRECTION, [{ x: 1, y: 0, dir: 0 }]],
  ])('says nothing when a second %s click comes too late', async (_, phase, options) => {
    const call = vi
      .spyOn(Meteor, 'callAsync')
      .mockRejectedValue({ error: 409, reason: 'No position to choose right now.' });
    await openBoard({ game: respawn(phase, options) });
    renderAt(<Board />);

    await userEvent.click(
      phase === GameState.RESPAWN_PHASE.CHOOSE_POSITION ? positions()[0] : directions()[0]
    );

    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    // The rejection settles on the next turn of the loop; give it one before looking.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modalAlert).not.toHaveBeenCalled();
  });

  it('offers nothing to the other players', async () => {
    await openBoard({
      game: respawn(GameState.RESPAWN_PHASE.CHOOSE_POSITION, [{ x: 1, y: 1 }], 'someone-else'),
    });

    renderAt(<Board />);

    expect(positions()).toHaveLength(0);
  });

  // While the server picks the next robot it clears `selectOptions` to null; the options
  // for that robot arrive in a later write. Nothing may throw in between.
  it('offers nothing while the options for this robot have not been written yet', async () => {
    await openBoard({ game: respawn(GameState.RESPAWN_PHASE.CHOOSE_POSITION, null) });

    renderAt(<Board />);

    expect(positions()).toHaveLength(0);
  });
});

describe('game over', () => {
  it('names the winner above a board that stays on screen', async () => {
    await openBoard({ game: { gamePhase: GameState.PHASE.ENDED, winner: 'them', announce: true } });

    renderAt(<Board />);

    // The card panel's heading says "Game over"; this one names the winner.
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('them has won the game!');
    // The notice takes the strip's place; the finished board can still be looked at.
    expect(document.querySelector('.announce-bar')).toBeNull();
    expect(board().querySelectorAll('span.tile').length).toBeGreaterThan(0);
    expect(robot()).toBeInTheDocument();
  });

  // Closing is the chat panel's exit button, the one control that handles leaving and
  // closing for every screen; the board carried a second one for a finished game.
  it('offers no close button of its own', async () => {
    await openBoard({ game: { gamePhase: GameState.PHASE.ENDED, winner: 'them' } });
    renderAt(<Board />);

    expect(screen.queryByRole('button', { name: 'Close game' })).not.toBeInTheDocument();
  });
});

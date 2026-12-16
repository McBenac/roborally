// @vitest-environment jsdom
// The lobby's game options: the owner's four-way timed rounds choice, and the plain answer
// everybody else reads. modalDialogs is mocked so a rejection's message is what gets asserted.
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client/helper/modalDialogs.ts', () => ({
  modalAlert: vi.fn(),
  modalConfirm: vi.fn(async () => true),
}));

import { GameOptions } from '../../client/views/game/GameOptions.tsx';
import { modalAlert } from '../../client/helper/modalDialogs.ts';
import { insertGame, insertPlayer } from '../helpers/fixtures.js';
import { loginAs, logout, resetFakeCollections } from '../setup.js';
import { renderAt, resetRouter, setRoute } from '../helpers/router.tsx';
import { setSubscriptionsLoading } from '../stubs/react-meteor-data.js';

beforeEach(async () => {
  resetFakeCollections();
  resetRouter();
  setSubscriptionsLoading(false);
  await loginAs('me');
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

/** A lobby the caller is looking at. */
async function openLobby({
  ownerId = 'me',
  started = false,
  timedRounds = false,
  roundSeconds = 30,
} = {}) {
  // The fixture reads the document straight back, so there is always one.
  const game = (await insertGame({
    userId: ownerId,
    author: ownerId,
    started,
    timedRounds,
    roundSeconds,
  }))!;
  setRoute(`/games/${game._id}`);
  return game;
}

const radio = (name: string) => screen.getByRole('radio', { name });
const radios = () => screen.queryAllByRole('radio');
const answer = () => screen.getByText('Timed rounds').nextElementSibling;
const hint = () => screen.queryByText(/seconds to program/);

describe('GameOptions for the owner', () => {
  it('offers Off and the four lengths, with the stored choice checked', async () => {
    await openLobby({ timedRounds: true, roundSeconds: 60 });

    renderAt(<GameOptions />);

    expect(screen.getByRole('heading', { name: 'Game options' })).toBeVisible();
    expect(screen.getByRole('radiogroup', { name: 'Timed rounds' })).toBeVisible();
    expect(radios().map((r) => r.textContent)).toEqual(['Off', '15s', '30s', '60s', '90s']);
    expect(radios().map((r) => r.getAttribute('aria-checked'))).toEqual([
      'false',
      'false',
      'false',
      'true',
      'false',
    ]);
  });

  it('checks Off for an untimed game, whatever length is stored', async () => {
    await openLobby({ timedRounds: false, roundSeconds: 90 });

    renderAt(<GameOptions />);

    expect(radio('Off')).toHaveAttribute('aria-checked', 'true');
    expect(radio('90s')).toHaveAttribute('aria-checked', 'false');
  });

  it('sends a length with the option on', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby();
    renderAt(<GameOptions />);

    await userEvent.click(radio('90s'));

    expect(call).toHaveBeenCalledWith('setTimedRounds', {
      gameId: game._id,
      timedRounds: true,
      roundSeconds: 90,
    });
  });

  it('sends Off with the stored length, so turning it back on starts from there', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby({ timedRounds: true, roundSeconds: 60 });
    renderAt(<GameOptions />);

    await userEvent.click(radio('Off'));

    expect(call).toHaveBeenCalledWith('setTimedRounds', {
      gameId: game._id,
      timedRounds: false,
      roundSeconds: 60,
    });
  });

  it('sends nothing for the choice already checked', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    await openLobby({ timedRounds: true, roundSeconds: 30 });
    renderAt(<GameOptions />);

    await userEvent.click(radio('30s'));

    expect(call).not.toHaveBeenCalled();
  });

  it('moves the choice with the arrow keys, wrapping at both ends', async () => {
    const call = vi.spyOn(Meteor, 'callAsync').mockResolvedValue(undefined);
    const game = await openLobby();
    renderAt(<GameOptions />);
    radio('Off').focus();

    await userEvent.keyboard('{ArrowRight}');
    expect(radio('15s')).toHaveFocus();
    expect(call).toHaveBeenLastCalledWith('setTimedRounds', {
      gameId: game._id,
      timedRounds: true,
      roundSeconds: 15,
    });

    // The stub never re-renders, so the game still reads Off: one step back from 15s is Off,
    // which is already checked, and a second step wraps around to 90s.
    await userEvent.keyboard('{ArrowLeft}');
    expect(radio('Off')).toHaveFocus();
    expect(call).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{ArrowUp}');
    expect(radio('90s')).toHaveFocus();
    expect(call).toHaveBeenLastCalledWith('setTimedRounds', {
      gameId: game._id,
      timedRounds: true,
      roundSeconds: 90,
    });
  });

  it('keeps one tab stop: only the checked choice is reachable by Tab', async () => {
    await openLobby({ timedRounds: true, roundSeconds: 90 });

    renderAt(<GameOptions />);

    expect(radios().map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '-1', '-1', '-1', '0']);
  });

  it('surfaces a rejection to the owner', async () => {
    vi.spyOn(Meteor, 'callAsync').mockRejectedValue({ reason: 'Game already started.' });
    await openLobby();
    renderAt(<GameOptions />);

    await userEvent.click(radio('60s'));

    await vi.waitFor(() => expect(modalAlert).toHaveBeenCalledWith('Game already started.'));
  });

  it('shows the answer only, once the game has started', async () => {
    await openLobby({ started: true, timedRounds: true, roundSeconds: 60 });

    renderAt(<GameOptions />);

    expect(radios()).toHaveLength(0);
    expect(answer()).toHaveTextContent('60 seconds');
  });
});

describe('GameOptions for everybody else', () => {
  it.each([
    [false, 30, 'Off'],
    [true, 30, '30 seconds'],
    [true, 90, '90 seconds'],
  ])('reads timed %s, %i s as "%s" to a seated guest', async (timedRounds, roundSeconds, text) => {
    const game = await openLobby({ ownerId: 'them', timedRounds, roundSeconds });
    await insertPlayer(game._id, { userId: 'me', name: 'me' });

    renderAt(<GameOptions />);

    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(answer()).toHaveTextContent(text);
    // Outlined, not filled: a fact to read, not a choice.
    expect(screen.getByText(text)).toHaveClass('rounded-full', 'border-line', 'text-white');
    expect(screen.getByText(text)).not.toHaveClass('bg-teal');
  });

  it('reads the answer to a logged-out reader', async () => {
    await openLobby({ ownerId: 'them', timedRounds: true, roundSeconds: 60 });
    logout();

    renderAt(<GameOptions />);

    expect(radios()).toHaveLength(0);
    expect(answer()).toHaveTextContent('60 seconds');
  });
});

describe('the hint under the choice', () => {
  it('says what a timed game does, with its length', async () => {
    await openLobby({ ownerId: 'them', timedRounds: true, roundSeconds: 60 });

    renderAt(<GameOptions />);

    expect(hint()).toHaveTextContent(
      'All players, 60 seconds to program. Empty registers are filled at random.'
    );
  });

  // The stored length is a timed game's alone; the last player's clock is 30 s regardless.
  it('says what an untimed game does, whatever length is stored', async () => {
    await openLobby({ timedRounds: false, roundSeconds: 60 });

    renderAt(<GameOptions />);

    expect(hint()).toHaveTextContent(
      'Last player, 30 seconds to program. Empty registers are filled at random.'
    );
  });
});

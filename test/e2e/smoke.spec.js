import { expect, test } from '@playwright/test';

// The one browser journey. It is the only test that sees the build: a broken
// rspack.config.js, a stylesheet that stopped applying, a Blaze template whose helper
// renamed a field, a route that renders nothing — the vitest suite cannot see any of
// those, because it never builds a bundle. Keep it to one journey, host only, one player:
// a solo game on the `default` board (min_player 1) plays a full register in one browser
// context, and in an untimed game, which this one is, the 30 s programming timer never
// starts with one player. A timed game starts it at every deal, solo too, so the journey
// turns timed rounds on and back off before the start.
//
// Every run signs up a fresh account, so nothing here depends on the state of the dev
// database and nothing has to be reset between runs.

test('a new player signs up, creates a game and plays a register', async ({ page }) => {
  const stamp = Date.now();
  const email = `e2e-${stamp}@example.com`;
  // The display name is the local part of the address, lowercased (server/accounts.ts).
  const displayName = `e2e-${stamp}`;
  let gameId;

  // Collected for the whole journey and asserted at the very end, so a failure
  // anywhere along the way still reports what the browser complained about.
  const browserErrors = [];
  page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
  // One console error is let through, and only this one. react-meteor-data@4.0.1's `useTracker`
  // builds its Tracker computation during render and forces an update on any change, mounted or
  // not, so a subscription answering between render and commit updates an unmounted fiber and
  // React 19 warns. Upstream meteor/react-packages#386, open since 2023, no released fix. It fires
  // on slow runners (CI: twice a run; locally: once at 150 ms of added latency, right after the
  // lobby mounts) and costs a re-render, nothing else. Everything else still fails the run.
  const KNOWN_WARNINGS = [
    /Can't perform a React state update on a component that hasn't mounted yet/,
    // The SockJS copy in Meteor's socket-stream-client adds an `unload` listener at load, even
    // when DDP uses a plain WebSocket. Chromium 158 blocks `unload` and logs this; nothing breaks.
    /Permissions policy violation: unload is not allowed in this document/,
  ];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (KNOWN_WARNINGS.some((known) => known.test(message.text()))) return;
    browserErrors.push(`console: ${message.text()}`);
  });

  await test.step('the logged-out page renders', async () => {
    await page.goto('/');
    await expect(page.locator('h2', { hasText: 'roborally' })).toBeVisible();
    await expect(page.locator('#login-buttons')).toBeVisible();
    await expect(page.locator('#login-sign-in-link')).toBeVisible();
  });

  await test.step('every stylesheet layer is applied', async () => {
    // One computed-style assertion per cascade layer of tailwind.css, each taken from the
    // layer's own rules, so a failure names the part of the stylesheet that stopped
    // applying: the @theme's tokens, the app's own @layer base rules, its @layer components
    // rules, and the generated utilities. game.css and gamecard.css need a board on
    // screen; see 'start the game'.

    // @theme: `bg-brand`, on the landing card's GitHub button — stock Tailwind has no such
    // token, so this is the app's palette reaching a utility.
    await expect(page.getByRole('link', { name: 'GitHub' })).toHaveCSS(
      'background-color',
      'rgb(51, 122, 183)'
    );
    // @layer base: the teal ground on `body`, and Montserrat on a heading — the self-hosted
    // @font-face resolving, not the fallback stack.
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(112, 185, 176)');
    await expect(page.locator('h2', { hasText: 'roborally' })).toHaveCSS(
      'font-family',
      /^Montserrat/
    );
    // @layer components: the panel, and the star divider's 2px rule beating Preflight's `hr`.
    await expect(page.locator('.panel').first()).toHaveCSS('background-color', 'rgb(44, 62, 80)');
    await expect(page.locator('hr.star-well').first()).toHaveCSS('height', '2px');
    // @layer utilities: the accounts item's link is a 40px row like Games and Ranking.
    await expect(page.locator('#login-buttons a')).toHaveCSS('height', '40px');
  });

  await test.step('sign up', async () => {
    await page.locator('#login-sign-in-link').click();
    await page.locator('#signup-link').click();
    await page.locator('#login-username').fill(displayName);
    await page.locator('#login-email').fill(email);
    await page.locator('#login-password').fill('e2e-password');
    // Reads CREATE ACCOUNT in the sign-up flow; same button, same id, as SIGN IN.
    await page.locator('#login-buttons-password').click();

    await expect(page.locator('#login-name-link')).toContainText(displayName);
    await expect(page.getByRole('link', { name: 'Games' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Ranking' })).toBeVisible();
    await expect(page.locator('h2', { hasText: 'Open games' })).toBeVisible();
  });

  await test.step('create a game', async () => {
    const form = page.locator('form', { has: page.locator('input[name="name"]') });
    await form.locator('input[name="name"]').fill(`e2e ${stamp}`);
    await form.locator('input[type="submit"]').click();

    // createGame resolves with the id and the form handler routes to the lobby.
    await expect(page).toHaveURL(/\/games\/[^/]+$/);
    gameId = page.url().split('/').pop();

    await expect(page.locator('h2', { hasText: 'Game owner' })).toContainText(displayName);
    await expect(page.locator('ol li', { hasText: displayName })).toBeVisible();
    await expect(page.locator('.messages .system', { hasText: 'joined the game' })).toContainText(
      displayName
    );
    // createGame pre-selects board 0, which is `default`.
    await expect(page.locator('.selected-board .board-thumbnail')).toHaveId('default');
    await expect(page.locator('a.start')).toBeVisible();
  });

  const selectBoard = async (boardName) => {
    await page.locator('a.select').click();
    await expect(page).toHaveURL(new RegExp(`/select/${gameId}$`));
    await expect(page.getByRole('tablist')).toBeVisible();
    // The thumbnail's id is the board name; the click handler reads it from there.
    await page.locator(`.boardchoice:has(#${boardName})`).click();
    await expect(page).toHaveURL(new RegExp(`/games/${gameId}$`));
    await expect(page.locator('.selected-board .board-thumbnail')).toHaveId(boardName);
  };

  await test.step('the lobby fits a phone', async () => {
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(wide).toBeLessThanOrEqual(0);
    await page.setViewportSize(desktop);
  });

  await test.step('change the board, then change it back', async () => {
    // `default` is already selected, so a single selection would prove nothing; going
    // through risky_exchange makes both round trips observable. Both boards are on the
    // Beginner tab, the active one for a new game, so no tab click is needed. The game
    // has to END on `default`, the board the rest of the journey is written for.
    await selectBoard('risky_exchange');
    await selectBoard('default');
  });

  await test.step('turn timed rounds on, then off again', async () => {
    // Nothing else sends setTimedRounds's `$set` of both fields past the real validator.
    const rounds = page.getByRole('radiogroup', { name: 'Timed rounds' });
    await expect(rounds.getByRole('radio', { name: 'Off' })).toHaveAttribute(
      'aria-checked',
      'true'
    );

    await rounds.getByRole('radio', { name: '60s' }).click();
    // The radio follows the game document, so it moves only once the write comes back.
    await expect(rounds.getByRole('radio', { name: '60s' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(page.getByText('All players, 60 seconds to program.')).toBeVisible();

    await rounds.getByRole('radio', { name: 'Off' }).click();
    await expect(rounds.getByRole('radio', { name: 'Off' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    // An option change says nothing in the chat: the start lists the options, once.
    await expect(page.locator('.messages .system', { hasText: 'rounds' })).toHaveCount(0);
  });

  await test.step('start the game', async () => {
    await page.locator('a.start').click();
    // gamePageActions' autorun routes to the board as soon as the game is `started`.
    await expect(page).toHaveURL(new RegExp(`/board/${gameId}$`));
    await expect(page.locator('#board')).toBeVisible();
    await expect(page.locator('.robot.r0')).toBeVisible();
    // Dealing is ~0.5 s of server-side sleeps before the program phase opens.
    await expect(page.locator('.right-panel h3', { hasText: 'Program cards' })).toBeVisible();
    // The options the game started with, in one chat line: timed rounds went back to Off.
    await expect(
      page.locator('.messages .system', {
        hasText:
          'Game started — Timed rounds: Off, Max players: 8, Robots: Player profile, Join requests: Allowed',
      })
    ).toBeVisible();

    // The two stylesheet layers that only apply once a board is on screen.
    // game.css positions the board; `--tile-size` is then set on it by board.js from
    // the measured width, so a value here also proves that sizing code ran.
    await expect(page.locator('#board')).toHaveCSS('position', 'relative');
    await expect(page.locator('#board')).toHaveCSS('--tile-size', /^\s*\d+px$/);
    // gamecard.css.
    await expect(page.locator('.gamecard').first()).toHaveCSS('aspect-ratio', '99 / 153');
    await expect(page.locator('.gamecard').first()).toHaveCSS('cursor', 'pointer');

    // Neither the board nor a card may be selected by a drag. The board's items are
    // absolutely positioned, so a drag inside it resolves in document order and used to
    // run on through the side panel and the chat; a slipped click while programming used
    // to highlight the priority digits. Asserted here because the vitest suite never
    // builds a bundle and so sees no stylesheet at all.
    await expect(page.locator('#board')).toHaveCSS('user-select', 'none');
    await expect(page.locator('.gamecard').first()).toHaveCSS('user-select', 'none');
  });

  await test.step('a malformed method call is refused with a 400', async () => {
    // The only place in the repo where the real jam:easy-schema validator runs: the vitest
    // suite swaps it for a pass-through stub, so nothing there can prove a rejection. The
    // page is signed in and on the board, so this exercises `checkArgs` on a live server
    // without disturbing the journey — a 400 means createGame never got as far as writing.
    // `Meteor` is a package global in the browser bundle, so it is on `window` even though
    // no app code uses globals.
    const result = await page.evaluate(() =>
      window.Meteor.callAsync('createGame', { name: 42 }).then(
        () => null,
        (error) => ({ error: error.error, reason: error.reason })
      )
    );
    expect(result?.error).toBe(400);
    // The reason names the offending field, rather than the generic 'Validation failed'
    // that the raw ValidationError would have carried to the browser.
    expect(result?.reason).toMatch(/Name/);
  });

  await test.step('the board page fits a phone', async () => {
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    // The tile is the window's width in twelfths, so this also waits for the new layout: 31px, or
    // 30px where the browser draws a scrollbar beside the page, as it does on Linux.
    await expect(page.locator('#board')).toHaveCSS('--tile-size', /^3[01]px$/);
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(wide).toBeLessThanOrEqual(0);
    await expect(page.getByRole('button', { name: /Fit board/ })).toBeHidden();
    await page.setViewportSize(desktop);
    await expect(page.getByRole('button', { name: /Fit board/ })).toBeVisible();
  });

  await test.step('program five cards', async () => {
    // A full hand: nine cards, none damaged yet. Waiting for it here keeps the loop below
    // from clicking before the `cards` subscription has delivered the deal.
    const hand = page.locator('.hand .gamecard.available');
    await expect(hand).toHaveCount(9);

    const unchosen = page.locator('.hand .gamecard.available:not(.chosen)');
    // Turns are preferred because they cannot move the robot: a step card in register 1
    // could walk it into a pit, and a robot waiting to respawn gets no reveal in the
    // registers that follow — which is what the next step counts. Falls back to any card
    // when the hand runs out of turns.
    const turns = unchosen.filter({ hasNot: page.locator('[class*="step-"]') });
    const chosen = page.locator('.playing .gamecard.played');

    for (let i = 0; i < 5; i++) {
      const card = (await turns.count()) > 0 ? turns.first() : unchosen.first();
      await card.click();
      // Each click runs the selectCard stub, which fills the current slot optimistically.
      // Wait for it before the next click so the clicks never outrun the stub.
      await expect(chosen).toHaveCount(i + 1);
    }
    await expect(page.locator('a.playBtn')).not.toHaveClass(/disabled/);

    // A button label may never wrap: it is sized from the row's own width through a
    // container query, which the vitest suite cannot see — it builds no stylesheet.
    const power = page.getByRole('button', { name: /power down/i });
    await expect(power).toHaveCSS('white-space', 'nowrap');
    await expect(power).toHaveCSS('height', '40px');
  });

  await test.step('play the cards and let register 1 resolve', async () => {
    await page.locator('a.playBtn').click();

    // Solo game: the one submit is the last submit, so the phase machine starts at once.
    const phase = page.locator('.right-panel h3').first();
    await expect(phase).toHaveText(
      /Revealing cards|Move bots|Move board|Fire lasers|Checkpoints|Repairing bots/
    );
    await expect(page.locator('.announce-bar')).toBeVisible();
    // Same container query, and the same blind spot: a wrapped chip doubles the row's
    // height, so the 30px is what proves the label still fits on one line.
    const chip = page.locator('.announce-bar li').first();
    await expect(chip).toHaveCSS('white-space', 'nowrap');
    await expect(chip).toHaveCSS('height', '30px');

    // The card being played is announced on the board with a CSS animation from
    // game.css (`.fadeInAndOut`, 1.75 s, once per register). A running animation on it
    // proves the stylesheet pipeline end to end, and does not depend on which card was
    // drawn — unlike the robot glide, which only plays for step cards.
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const card = document.querySelector('#board .gamecard.fadeInAndOut');
            return card ? card.getAnimations().length : 0;
          }),
        { timeout: 20_000, intervals: [100] }
      )
      .toBeGreaterThan(0);

    // The submitted program shows as five covered cards; each reveal turns one of them
    // into a real card. Two revealed means register 2 has started, which means register 1
    // ran all the way through movement, board elements, lasers and checkpoints.
    const revealed = page.locator('.player-robot .smallhand .gamecard.played');
    await expect.poll(() => revealed.count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  });

  expect(browserErrors).toEqual([]);
});

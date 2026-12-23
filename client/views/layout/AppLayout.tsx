// The page: navbar, the routed content (or the landing card for a visitor), the footer and
// the one dialog. Replaces the `applicationLayout` template, and with it the last Blaze
// root: the accounts menu is an ordinary child here, where the layout used to mount it by
// hand into an empty <li>.
import { NavLink, Outlet } from 'react-router';
import { useSubscribe, useTracker } from 'meteor/react-meteor-data';
import { AccountsMenu } from '../accounts/AccountsMenu.tsx';
import { useIsAdmin } from '../admin/useIsAdmin.ts';
import { paths } from '../routes.ts';
import { useRouteName } from '../useRouteParam.ts';
import { Play } from '../icons/Play.tsx';
import { UserNamesReady } from '../users/UserName.tsx';
import { UsersPill } from '../users/UsersPill.tsx';
import { Modal } from './Modal.tsx';

const NAV_LINK =
  'inline-flex h-10 items-center rounded-control px-3 font-display text-sm font-bold tracking-[.08em] uppercase no-underline hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal max-md:px-1.5 max-md:text-xs max-md:tracking-[.04em]';
const NAV_IDLE = 'text-white/55';
const NAV_CURRENT = 'text-teal';
const BTN_LG =
  'inline-flex h-12 items-center justify-center rounded-control px-6 text-base font-semibold no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const PRIMARY = `${BTN_LG} bg-brand text-white hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)] hover:text-white`;
const GHOST = `${BTN_LG} border border-white/22 text-white hover:border-white/40 hover:bg-raised`;
const STAR = 'star-well mt-3 mb-7';

function navClass({ isActive }: { isActive: boolean }) {
  return `${NAV_LINK} ${isActive ? NAV_CURRENT : NAV_IDLE}`;
}

function Navbar({ signedIn }: { signedIn: boolean }) {
  const admin = useIsAdmin();

  return (
    <nav className="absolute top-0 right-0 left-0 z-10 h-14 bg-navy max-md:h-11 shadow-[0_4px_6px_-1px_rgba(0,0,0,.1)]">
      <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between px-4 max-md:px-3 lg:px-6">
        <NavLink
          to={paths.gameList()}
          className="font-display text-xl font-bold tracking-[.02em] text-white uppercase no-underline hover:text-white max-md:mr-2 max-md:text-base"
        >
          RoboRally
        </NavLink>
        <ul className="m-0 flex min-w-0 list-none items-center gap-1 p-0 max-md:gap-0 font-display font-bold tracking-[.08em] uppercase">
          {signedIn && (
            <>
              <li>
                <NavLink to={paths.gameList()} className={navClass} end>
                  Games
                </NavLink>
              </li>
              <li>
                <NavLink to={paths.ranking()} className={navClass}>
                  Ranking
                </NavLink>
              </li>
              {admin && (
                <li>
                  <NavLink to={paths.admin()} className={navClass}>
                    Admin
                  </NavLink>
                </li>
              )}
            </>
          )}
          {/* `login-buttons` is contract: the browser journey keys on it. Relative, so the
              accounts panel hangs off this item's right edge. */}
          <li id="login-buttons" className="relative min-w-0">
            <AccountsMenu />
          </li>
        </ul>
      </div>
    </nav>
  );
}

/** The visitor's page: what the game is, the running version, and where the code lives. */
function Landing() {
  const version = Meteor.settings.public?.appVersion || 'development';
  // Stamped by the build when it knows the commit; nothing to show otherwise.
  const hash = Meteor.gitCommitHash ?? '';

  return (
    <main className="page">
      <section className="panel text-center">
        {/* An h2 reading "roborally": the browser journey's first assertion. */}
        <h2 className="mt-0 mb-0 text-5xl">roborally</h2>
        <hr className={STAR} />
        <p className="mx-auto mt-0 mb-0 max-w-[640px] text-xl leading-normal text-muted">
          A chaotic, competitive board game designed by Richard Garfield where players secretly
          program a sequence of movement cards to race their malfunctioning robots through a
          hazardous, obstacle-filled factory floor.
        </p>
        <h3 className="mt-14 mb-0 text-lg">Version</h3>
        <hr className={STAR} />
        <p className="mt-0 mb-0 text-base">{version}</p>
        {hash && <p className="mt-1 mb-0 font-mono text-[13px] text-muted">{hash}</p>}
        <h3 className="mt-14 mb-0 text-lg">Source</h3>
        <hr className={STAR} />
        <p className="mt-0 mb-5 text-base text-muted">
          Based on original <a href="https://github.com/marcelpanse/roborally">work</a> by Marcel
          Panse, the <a href="https://github.com/blinkingnoise/roborally">fork</a> by Tom Hlina and
          the Meteor 3 <a href="https://github.com/ben-morin/roborally">port</a> by Benjamin Morin.
        </p>
        <div className="flex justify-center gap-3">
          <a href="https://github.com/McBenac/roborally" className={PRIMARY}>
            GitHub
          </a>
          <a
            href="https://github.com/McBenac/roborally/commits/main"
            target="_blank"
            rel="noreferrer"
            className={GHOST}
          >
            Change log
          </a>
        </div>
      </section>
    </main>
  );
}

function Footer() {
  return (
    <footer className="mt-auto bg-navy-deep px-4 lg:px-6">
      <div className="mx-auto flex min-h-10 max-w-[1392px] items-center justify-between gap-4 py-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <UsersPill />
        </div>
        <span className="tutorial inline-flex items-center gap-2 text-sm font-semibold">
          <Play className="text-teal" />
          <a href="https://youtu.be/0l8Y-L5IZLE" target="_blank" rel="noreferrer">
            tutorial video
          </a>
        </span>
      </div>
    </footer>
  );
}

export function AppLayout() {
  // As the template's `loggingIn` helper had it: the user document, not the id, so a
  // visitor whose document has not arrived yet sees the landing card for that moment.
  const signedIn = useTracker(() => Meteor.user() != null);
  // One subscription for every <UserName> on the page; one each would be one per chat line.
  // Made at sign-in, so its readiness never covers a feed the server has not sent yet.
  const namesLoading = useSubscribe(signedIn ? 'userNames' : undefined);
  // No name is the route table's catch-all, whose page has a visitor's version of its own.
  const known = useRouteName() !== undefined;

  return (
    <div className="flex min-h-dvh w-full flex-col">
      <Navbar signedIn={signedIn} />
      {signedIn || !known ? (
        <main className="page">
          <UserNamesReady.Provider value={!namesLoading()}>
            <Outlet />
          </UserNamesReady.Provider>
        </main>
      ) : (
        <Landing />
      )}
      <Footer />
      <Modal />
    </div>
  );
}

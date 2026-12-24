// Any address the route table does not know: a robot going down a pit, and a way
// back to the games; for a visitor, the bare words and nothing of the game. Without this
// route React Router drew its own bare error screen.
import { useState } from 'react';
import { Link } from 'react-router';
import { useTracker } from 'meteor/react-meteor-data';
import { randomRobotSrc } from '../../lib/robotPictures.ts';
import { Panel } from '../layout/Panel.tsx';
import { paths } from '../routes.ts';

const PRIMARY =
  'inline-flex h-12 items-center justify-center rounded-control bg-brand px-6 text-base font-semibold text-white no-underline hover:bg-[color-mix(in_srgb,var(--color-brand)_88%,white)] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
// The size the robot ends at is its own style, so a reader who asked for no motion sees the
// robot already in the pit; the animation only supplies where it starts.
const FALLEN =
  'absolute inset-0 size-full scale-50 rotate-[200deg] brightness-75 motion-safe:animate-pit-fall';

export function NotFoundPage() {
  // The user document, as the layout reads it, so the two agree on who is a visitor.
  const signedIn = useTracker(() => Meteor.user() != null);
  // Picked once for the visit, so a reactive re-render does not swap the robot mid-fall.
  const [robot] = useState(() => randomRobotSrc());

  if (!signedIn) {
    return (
      <Panel className="mx-auto max-w-[640px]">
        <h2 className="m-0 text-[22px]">404 Not Found</h2>
      </Panel>
    );
  }

  return (
    <Panel className="mx-auto max-w-[640px]">
      <div className="relative mx-auto size-[150px] overflow-hidden rounded-card">
        <img className="size-full" src="/tiles/void.jpg" alt="" draggable={false} />
        <img className={FALLEN} src={robot} alt="" draggable={false} />
      </div>
      <p className="mt-6 mb-0 font-display text-7xl leading-none font-bold text-teal">404</p>
      <h2 className="mt-3 mb-0 text-[22px]">Off the board</h2>
      <hr className="star-well mt-3 mb-7" />
      <p className="mx-auto mt-0 mb-7 max-w-[420px] text-base leading-normal text-muted">
        Your robot fell into a pit. There is no page at this address.
      </p>
      <Link to={paths.gameList()} className={PRIMARY}>
        Back to the games
      </Link>
    </Panel>
  );
}

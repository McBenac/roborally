// The owner's X on another player's row, in the lobby's seat list and on the card panel. A
// subtle icon button: the confirmation, then `dismissPlayer`, and a refusal as a dialog.
import { useState } from 'react';
import { useTracker } from 'meteor/react-meteor-data';
import { dismissPlayer } from '../../../both/methods/games.ts';
import { modalAlert, modalConfirm } from '../../helper/modalDialogs.ts';
import { X } from '../icons/X.tsx';
import { accountName } from '../users/UserName.tsx';

// On a phone the unseen `after` box makes it 44px to a finger.
const BTN =
  'inline-flex max-md:after:absolute max-md:after:size-11 size-6 flex-none items-center justify-center rounded-card border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
const LIVE = 'cursor-pointer text-white/50 hover:bg-raised-hover hover:text-white';
const OFF = 'cursor-not-allowed text-white/20';

// The server's own words for the same refusal.
const OFF_TITLE = 'You can only remove a player during the program phase';

export interface DismissButtonProps {
  // The player the X removes.
  userId: string;
  // The name the row stored; the account's current name wins.
  name: string;
  // Outside the moments that player could leave.
  off: boolean;
  // Settles once the owner said no or the server answered, a refusal included.
  onDismiss: (name: string) => Promise<unknown>;
  className?: string;
}

export function DismissButton({
  userId,
  name: stored,
  off,
  onDismiss,
  className,
}: DismissButtonProps) {
  const name = useTracker(() => accountName(userId), [userId]) ?? stored;
  // Off from the click until the answer, so a double click sends one call.
  const [busy, setBusy] = useState(false);
  const send = () => {
    setBusy(true);
    onDismiss(name).finally(() => setBusy(false));
  };
  return (
    <button
      type="button"
      className={`${BTN} ${off || busy ? OFF : LIVE}${className ? ` ${className}` : ''}`}
      aria-label={`Remove ${name} from the game`}
      title={off ? OFF_TITLE : `Remove ${name}`}
      disabled={off || busy}
      onClick={send}
    >
      <X size={14} />
    </button>
  );
}

/** The owner's confirmation, then the call. Never rejects: a refusal is shown instead. */
export async function dismissAsync(gameId: string, userId: string, prompt: string) {
  if (!(await modalConfirm(prompt))) return;
  await dismissPlayer({ gameId, userId }).catch((error) => modalAlert(error.reason));
}

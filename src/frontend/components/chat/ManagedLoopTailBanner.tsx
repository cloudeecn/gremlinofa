import type { ManagedLoopTailLock } from '../../../shared/engine/lib/managedLoopRewind';

const HEADLINES: Record<ManagedLoopTailLock['kind'], string> = {
  stopped: 'Last turn was stopped.',
  failed: 'Last turn failed.',
  unanswered: 'Your last message got no reply.',
};

interface ManagedLoopTailBannerProps {
  kind: ManagedLoopTailLock['kind'];
  onEdit: () => void;
  onRollBack: () => void;
  /** Re-send the unanswered message as it is; only for `unanswered`. */
  onContinue?: () => void;
}

/**
 * A claude-agent / agy chat whose last turn was stopped, failed or got no
 * reply can't take a plain follow-up: the provider's own session and the
 * transcript would disagree about that turn. The way on is to edit the
 * message or roll back to before it, both of which rewind the session.
 */
export default function ManagedLoopTailBanner({
  kind,
  onEdit,
  onRollBack,
  onContinue,
}: ManagedLoopTailBannerProps) {
  return (
    <div className="border-t border-yellow-300 bg-yellow-50 px-4 py-3 text-sm text-yellow-900">
      <div className="mb-2 font-medium">{HEADLINES[kind]}</div>
      <div className="mb-3 text-xs text-yellow-800">
        Edit your message, or roll back to before it, to continue.
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          onClick={onEdit}
          className="rounded-md bg-yellow-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-yellow-700"
        >
          Edit message
        </button>
        <button
          onClick={onRollBack}
          className="rounded-md border border-yellow-600 bg-white px-3 py-1.5 text-xs font-medium text-yellow-700 transition-colors hover:bg-yellow-100"
        >
          Roll back to before it
        </button>
        {onContinue && (
          <button
            onClick={onContinue}
            className="rounded-md border border-yellow-600 bg-white px-3 py-1.5 text-xs font-medium text-yellow-700 transition-colors hover:bg-yellow-100"
          >
            Continue
          </button>
        )}
      </div>
    </div>
  );
}

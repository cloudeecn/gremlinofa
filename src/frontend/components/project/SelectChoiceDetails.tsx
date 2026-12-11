import type { SelectChoice, SelectChoiceNotice } from '../../../shared/protocol/types';
import Spinner from '../ui/Spinner';
import type { CapabilityLayer, CapabilityReview, CapabilitySupport } from './capabilitySupport';
import type { CapabilitySupportStatus } from './useCapabilitySupport';

const NOTICE_TONE_CLASS: Record<SelectChoiceNotice['tone'], string> = {
  caution: 'border-amber-300 bg-amber-50 text-amber-900',
  warning: 'border-yellow-300 bg-yellow-50 text-yellow-900',
  danger: 'border-red-300 bg-red-50 text-red-900',
};

const NEUTRAL_BOX_CLASS = 'border-gray-300 bg-white text-gray-800';

const SMALL_BUTTON_CLASS =
  'rounded-md border border-gray-400 bg-white px-2 py-0.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50';

const ACCEPT_BUTTON_CLASS =
  'rounded-md border border-blue-500 bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50';

/** The selected choice's capability, as the settings form has it. */
export interface ChoiceCapability {
  status: CapabilitySupportStatus;
  /** Undefined until it loads, and for a capability the frontend doesn't know */
  support: CapabilitySupport | undefined;
  error: string | null;
  review: CapabilityReview | null;
  /** A pick of this choice waits for support to record its acceptance; Save waits with it */
  pickWaiting: boolean;
  onRecheck: () => void;
  onRetry: () => void;
  onAccept: () => void;
}

interface SelectChoiceDetailsProps {
  choice: SelectChoice;
  /** Set when the choice names a capability */
  capability?: ChoiceCapability;
}

/**
 * A backend reason, fix or note, with its backtick spans shown as code. The
 * texts mark commands and settings with backticks because the reasons also
 * reach the model as tool output.
 */
function BackendText({ text }: { text: string }) {
  const parts = text.split(/`([^`]+)`/);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="font-mono">
            {part}
          </code>
        ) : (
          part
        )
      )}
    </>
  );
}

function FixList({ fix }: { fix?: string[] }) {
  if (!fix?.length) return null;
  return (
    <ul className="mt-1 list-disc space-y-0.5 pl-4">
      {fix.map(step => (
        <li key={step}>
          <BackendText text={step} />
        </li>
      ))}
    </ul>
  );
}

function RecheckButton({ checking, onRecheck }: { checking: boolean; onRecheck: () => void }) {
  return (
    <button type="button" onClick={onRecheck} disabled={checking} className={SMALL_BUTTON_CLASS}>
      {checking ? 'Checking…' : 'Re-check'}
    </button>
  );
}

function LayerList({ layers }: { layers: CapabilityLayer[] }) {
  return (
    <ul className="space-y-1">
      {layers.map(layer => (
        <li key={layer.id} title={layer.description || undefined}>
          <span className="flex items-baseline gap-1.5">
            <span
              aria-hidden="true"
              className={layer.on ? 'font-bold text-green-700' : 'font-bold text-gray-500'}
            >
              {layer.on ? '✓' : '✗'}
            </span>
            <span className={layer.on ? '' : 'text-gray-600'}>{layer.name}</span>
            <span className="sr-only">{layer.on ? 'on' : 'off'}</span>
          </span>
          {!layer.on && (!!layer.reason || !!layer.fix?.length) && (
            <div className="ml-5 text-gray-700">
              {layer.reason && (
                <p>
                  <BackendText text={layer.reason} />
                </p>
              )}
              <FixList fix={layer.fix} />
            </div>
          )}
          {layer.notAccepted && <p className="ml-5 text-gray-600 italic">{layer.notAccepted}</p>}
        </li>
      ))}
    </ul>
  );
}

function ReviewBox({
  review,
  acceptDisabled,
  onAccept,
}: {
  review: Exclude<CapabilityReview, { state: 'accepted' }>;
  /** While support reloads, so the record is built from the answer on screen */
  acceptDisabled: boolean;
  onAccept: () => void;
}) {
  // Only an unsupported record leaves code running (on the fallback).
  const blocking = review.state !== 'unsupported-record';
  return (
    <div
      data-review-state={review.state}
      className={`rounded-md border p-2 ${blocking ? 'border-red-300 bg-white text-gray-800' : NEUTRAL_BOX_CLASS}`}
    >
      <p className={`font-semibold ${blocking ? 'text-red-700' : ''}`}>{review.title}</p>
      <p className="mt-0.5">{review.body}</p>
      {(review.state === 'dropped' || review.state === 'mode-unavailable') && (
        <p className="mt-1">Accepted: {review.accepted.map(layer => layer.name).join(', ')}</p>
      )}
      {review.state === 'dropped' && (
        <div className="mt-1">
          <p>Missing now:</p>
          <ul className="mt-0.5 space-y-1">
            {review.missing.map(layer => (
              <li key={layer.id} className="text-red-700">
                <span className="font-medium">✗ {layer.name}</span>
                {layer.reason && (
                  <p className="ml-4">
                    <BackendText text={layer.reason} />
                  </p>
                )}
                <div className="ml-4">
                  <FixList fix={layer.fix} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {review.acceptLabel && (
        <button
          type="button"
          onClick={onAccept}
          disabled={acceptDisabled}
          className={`mt-2 ${ACCEPT_BUTTON_CLASS}`}
        >
          {review.acceptLabel}
        </button>
      )}
    </div>
  );
}

/**
 * What the settings form shows under a select for its selected choice, top
 * to bottom: the capability's loading or fetch-error line, an "Unsupported
 * here" box with reason and fixes, the choice's notice in its tone with the
 * capability's layers and host notes, and the review of the stored record
 * when it needs the user.
 */
export default function SelectChoiceDetails({ choice, capability }: SelectChoiceDetailsProps) {
  const { notice } = choice;
  const support = capability?.support;
  const checking = capability?.status === 'loading';
  const layers = support?.layers ?? [];
  const notes = support?.notes ?? [];
  const review = capability?.review;
  if (!notice && !capability) return null;

  return (
    // Reasons and fixes carry long unbroken tokens (sysctl names, paths).
    <div className="mt-2 space-y-2 text-xs break-words">
      {capability && checking && !support && (
        <div className="flex items-center gap-2 text-gray-600">
          <Spinner size={12} />
          <span>Checking support…</span>
        </div>
      )}

      {capability?.status === 'error' && (
        <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-2 text-red-800">
          <p>
            {support ? "Couldn't re-check support" : "Couldn't check support"}: {capability.error}
          </p>
          {capability.pickWaiting && (
            <p className="mt-0.5">
              Save waits until support loads, so this pick can record what it accepts. Retry, or
              pick another choice.
            </p>
          )}
          <button
            type="button"
            onClick={capability.onRetry}
            className={`mt-1 ${SMALL_BUTTON_CLASS}`}
          >
            Retry
          </button>
        </div>
      )}

      {capability && support && !support.supported && (
        <div className="rounded-md border border-gray-300 bg-gray-100 p-2 text-gray-800">
          <div className="flex items-start justify-between gap-2">
            <p className="font-semibold">Unsupported here</p>
            <RecheckButton checking={checking} onRecheck={capability.onRecheck} />
          </div>
          {support.reason && (
            <p className="mt-0.5">
              <BackendText text={support.reason} />
            </p>
          )}
          <FixList fix={support.fix} />
        </div>
      )}

      {(notice || layers.length > 0 || notes.length > 0) && (
        <div
          className={`space-y-1.5 rounded-md border p-2 ${notice ? NOTICE_TONE_CLASS[notice.tone] : NEUTRAL_BOX_CLASS}`}
          data-tone={notice?.tone}
        >
          {notice && <p className="font-semibold">{notice.title}</p>}
          {capability && layers.length > 0 && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-medium">Layers</span>
                {support?.supported && (
                  <RecheckButton checking={checking} onRecheck={capability.onRecheck} />
                )}
              </div>
              <LayerList layers={layers} />
            </div>
          )}
          {notice && <p className="whitespace-pre-line">{notice.body}</p>}
          {notes.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4">
              {notes.map(note => (
                <li key={note}>
                  <BackendText text={note} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {capability && review && review.state !== 'accepted' && (
        <ReviewBox review={review} acceptDisabled={checking} onAccept={capability.onAccept} />
      )}
    </div>
  );
}

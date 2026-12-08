import { useEffect, useState } from 'react';
import Modal from '../ui/Modal';
import CopyButton from '../ui/CopyButton';

/** Past this the `<pre>` shows a head only; image-heavy requests run to megabytes. */
const MAX_RENDERED_CHARS = 200_000;

export interface JsonViewContent {
  text: string;
  /** One line above the JSON, e.g. where it is sent. */
  caption?: string;
}

interface JsonViewModalProps {
  title: string;
  onClose: () => void;
  /** Runs once per open: the modal is mounted only while shown. */
  load: () => Promise<JsonViewContent> | JsonViewContent;
}

/** Read-only JSON viewer with a copy button. Copy always takes the full text. */
export default function JsonViewModal({ title, onClose, load }: JsonViewModalProps) {
  const [content, setContent] = useState<JsonViewContent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(load)
      .then(loaded => {
        if (!cancelled) setContent(loaded);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
    // `load` is an inline closure at every call site; refetching per render would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const truncated = !!content && content.text.length > MAX_RENDERED_CHARS;

  return (
    <Modal isOpen onClose={onClose} size="xl" position="bottom" ariaLabel={title}>
      <div className="flex max-h-[85dvh] flex-col rounded-t-2xl bg-white md:max-h-[700px] md:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <button
            onClick={onClose}
            className="text-gray-400 transition-colors hover:text-gray-600"
            title="Close"
          >
            ✕
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          {content?.caption && (
            <div className="mb-2 font-mono text-xs break-all text-gray-500">{content.caption}</div>
          )}
          {error ? (
            <div className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700">
              {error}
            </div>
          ) : content ? (
            <>
              <pre className="overflow-x-auto rounded bg-gray-50 p-3 font-mono text-xs whitespace-pre-wrap text-gray-800">
                {truncated ? content.text.slice(0, MAX_RENDERED_CHARS) : content.text}
              </pre>
              {truncated && (
                <div className="mt-2 text-xs text-gray-500">
                  Showing the first {MAX_RENDERED_CHARS.toLocaleString()} of{' '}
                  {content.text.length.toLocaleString()} characters. Copy takes all of it.
                </div>
              )}
            </>
          ) : (
            <div className="p-3 text-sm text-gray-500">Loading…</div>
          )}
        </div>
        {content && (
          <div className="flex justify-end border-t border-gray-200 px-4 py-3">
            <CopyButton
              getText={() => content.text}
              label="📋 Copy JSON"
              title="Copy JSON"
              className="rounded-lg bg-gray-100 px-3 py-1.5 text-sm text-gray-700 transition-colors hover:bg-gray-200"
            />
          </div>
        )}
      </div>
    </Modal>
  );
}

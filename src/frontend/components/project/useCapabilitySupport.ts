import { useCallback, useEffect, useRef, useState } from 'react';
import { loadCapabilitySupport, type CapabilitySupportMap } from './capabilitySupport';

export type CapabilitySupportStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface CapabilitySupportState {
  /** `loading` covers the first fetch, a retry and a re-check. */
  status: CapabilitySupportStatus;
  /** The last answer; kept while a re-check runs and after one fails. */
  supports: CapabilitySupportMap | null;
  /** Why the last fetch failed */
  error: string | null;
  /** Ask the backend to probe again. */
  recheck: () => void;
  /** Fetch again after a failure, from the backend's cache. */
  retry: () => void;
  /** The last answer, fetched first when there is none; rejects when that fetch fails. */
  ensure: () => Promise<CapabilitySupportMap>;
}

interface Answer {
  supports: CapabilitySupportMap | null;
  error: string | null;
  /** A retry or re-check is running (the first fetch shows as loading without it). */
  busy: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Support for the capabilities the form shows. Fetched once per view, when
 * the first capability shows up (and again only for capabilities it hasn't
 * asked about); later answers come from `recheck` and `retry`. An answer to
 * a request that a newer one replaced is dropped.
 */
export function useCapabilitySupport(capabilities: readonly string[]): CapabilitySupportState {
  const key = [...new Set(capabilities)].sort().join('\n');
  const [answer, setAnswer] = useState<Answer>({ supports: null, error: null, busy: false });
  const requestSeq = useRef(0);
  const inFlight = useRef<Promise<CapabilitySupportMap> | null>(null);
  const latest = useRef<CapabilitySupportMap | null>(null);
  const requested = useRef(new Set<string>());

  const load = useCallback((wanted: readonly string[], recheck: boolean) => {
    for (const capability of wanted) requested.current.add(capability);
    const seq = ++requestSeq.current;
    const request = loadCapabilitySupport([...requested.current], recheck).then(
      supports => {
        if (seq === requestSeq.current) {
          inFlight.current = null;
          latest.current = supports;
          setAnswer({ supports, error: null, busy: false });
        }
        return supports;
      },
      (error: unknown) => {
        if (seq === requestSeq.current) {
          inFlight.current = null;
          console.debug('[useCapabilitySupport] support fetch failed:', error);
          setAnswer(prev => ({ ...prev, error: errorText(error), busy: false }));
        }
        throw error;
      }
    );
    inFlight.current = request;
    return request;
  }, []);

  useEffect(() => {
    const wanted = key ? key.split('\n') : [];
    if (wanted.every(capability => requested.current.has(capability))) return;
    // A failure is in `answer.error`; nothing else waits on this request.
    load(wanted, false).catch(() => {});
  }, [key, load]);

  const wanted = key ? key.split('\n') : [];
  const reload = (recheck: boolean) => {
    setAnswer(prev => ({ ...prev, busy: true }));
    return load(wanted, recheck);
  };

  let status: CapabilitySupportStatus = 'idle';
  if (answer.busy || (key && !answer.supports && !answer.error)) status = 'loading';
  else if (answer.error) status = 'error';
  else if (answer.supports) status = 'ready';

  return {
    status,
    supports: answer.supports,
    error: answer.error,
    recheck: () => {
      reload(true).catch(() => {});
    },
    retry: () => {
      reload(false).catch(() => {});
    },
    ensure: () => {
      if (latest.current) return Promise.resolve(latest.current);
      return inFlight.current ?? reload(false);
    },
  };
}

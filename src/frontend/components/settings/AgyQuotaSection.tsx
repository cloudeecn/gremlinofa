import { useEffect, useRef, useState } from 'react';
import Spinner from '../ui/Spinner';
import { gremlinClient } from '../../client';
import { formatTimestamp } from '../../lib/messageFormatters';
import type { AgyUsageBucket, AgyUsageSummary } from '../../../shared/protocol/types';

interface AgyQuotaSectionProps {
  apiDefId: string;
}

function clampPercent(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.round(Math.min(1, Math.max(0, fraction)) * 100);
}

function barColorClass(percent: number): string {
  if (percent <= 20) return 'bg-red-500';
  if (percent <= 50) return 'bg-yellow-500';
  return 'bg-green-500';
}

function formatBucketLabel(bucket: AgyUsageBucket): string {
  const name = bucket.name.trim();
  const win = bucket.window.trim();
  if (!name) return win || bucket.id;
  if (!win || name.toLowerCase().includes(win.toLowerCase())) return name;
  return `${name} (${win})`;
}

/**
 * Format an ISO-8601 reset timestamp. `agy` reports Unix epoch zero when a
 * bucket has not been touched yet, so non-positive timestamps are omitted.
 */
function formatResetTime(resetTime: string): string | null {
  if (!resetTime) return null;
  const ms = Date.parse(resetTime);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return formatTimestamp(new Date(ms));
}

/**
 * On-demand account quota viewer for an `agy` definition. Fetches only on user
 * click so visiting Settings never spawns `agy usage` subprocesses.
 */
export default function AgyQuotaSection({ apiDefId }: AgyQuotaSectionProps) {
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState<AgyUsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleCheckQuota = async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await gremlinClient.getAgyUsage(apiDefId);
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setSummary(next);
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setSummary(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  };

  return (
    <div className="mb-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="font-medium text-gray-700">Account quota</span>
          {summary?.fetchedAt && Number.isFinite(summary.fetchedAt) && summary.fetchedAt > 0 && (
            <span className="ml-1.5 text-[11px] text-gray-500">
              · Updated {formatTimestamp(new Date(summary.fetchedAt))}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={handleCheckQuota}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 rounded border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {loading && <Spinner size={12} />}
          {loading ? 'Checking…' : summary ? 'Refresh Quota' : 'Check Quota'}
        </button>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-red-600">
          {error}
        </p>
      )}

      {summary && (
        <div className="mt-2 space-y-2.5 border-t border-gray-200 pt-2">
          {summary.description && (
            <p className="text-[11px] text-gray-500">{summary.description}</p>
          )}
          {summary.groups.length === 0 ? (
            <p className="text-gray-500 italic">No quota groups reported.</p>
          ) : (
            summary.groups.map((group, groupIdx) => (
              <div key={`${group.name}-${groupIdx}`} className="space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="font-medium text-gray-800">{group.name}</span>
                  {group.description && (
                    <span className="text-[11px] text-gray-500">{group.description}</span>
                  )}
                </div>
                <div className="space-y-1">
                  {group.buckets.map((bucket, bucketIdx) => {
                    const percent = clampPercent(bucket.remainingFraction);
                    const label = formatBucketLabel(bucket);
                    const resetLabel = formatResetTime(bucket.resetTime);
                    return (
                      <div
                        key={bucket.id || `${bucket.name}-${bucket.window}-${bucketIdx}`}
                        title={bucket.description}
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5"
                      >
                        <span className="w-20 shrink-0 text-gray-600">{label}</span>
                        <div
                          role="progressbar"
                          aria-label={`${group.name} ${label} remaining`}
                          aria-valuenow={percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-gray-200"
                        >
                          <div
                            className={`h-full rounded-full transition-all ${barColorClass(percent)}`}
                            style={{ width: `${percent}%` }}
                          />
                        </div>
                        <span className="w-9 shrink-0 text-right font-medium text-gray-800 tabular-nums">
                          {percent}%
                        </span>
                        {resetLabel && (
                          <span className="shrink-0 text-[11px] text-gray-500">
                            Resets {resetLabel}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

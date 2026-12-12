import { useEffect, type RefObject } from 'react';

/**
 * Sizes a textarea to its content whenever `value` changes. The cap is the
 * caller's CSS (`max-h-*` classes): past it the textarea scrolls.
 */
export function useAutoGrowTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string
): void {
  useEffect(() => {
    const textarea = ref.current;
    if (!textarea) return;
    // Reset first, or scrollHeight never drops below the current height and
    // deleting text wouldn't shrink it
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [ref, value]);
}

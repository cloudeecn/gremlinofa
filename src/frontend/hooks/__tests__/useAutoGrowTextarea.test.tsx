import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { useRef } from 'react';
import { useAutoGrowTextarea } from '../useAutoGrowTextarea';

const LINE_HEIGHT = 20;
/** The inline height each scrollHeight read happened under. */
let measuredUnder: string[] = [];

// jsdom has no layout: fake scrollHeight as one line per line of text
beforeEach(() => {
  measuredUnder = [];
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      measuredUnder.push(this.style.height);
      return this.value.split('\n').length * LINE_HEIGHT;
    },
  });
});

afterEach(() => {
  delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
});

/** Like ProjectView's composer: the value only counts once the textarea exists. */
function Composer({ value, hasTextarea }: { value: string; hasTextarea: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrowTextarea(ref, hasTextarea ? value : '');
  return hasTextarea ? <textarea ref={ref} value={value} readOnly /> : null;
}

describe('useAutoGrowTextarea', () => {
  it('fits the textarea to its text whenever the value changes, measuring from an auto height', () => {
    const steps: Array<{ label: string; value: string; hasTextarea: boolean }> = [
      { label: 'a draft before the textarea exists', value: 'one\ntwo', hasTextarea: false },
      { label: 'the textarea appears with it', value: 'one\ntwo', hasTextarea: true },
      { label: 'grows', value: 'one\ntwo\nthree', hasTextarea: true },
      { label: 'same value again', value: 'one\ntwo\nthree', hasTextarea: true },
      { label: 'shrinks', value: 'one', hasTextarea: true },
      { label: 'empty', value: '', hasTextarea: true },
    ];

    const { container, rerender } = render(<Composer {...steps[0]} />);
    let lastCounted: string | undefined;
    let measurements = 0;
    steps.forEach((step, index) => {
      if (index > 0) rerender(<Composer {...step} />);
      // The oracle: a measurement each time the counted value changes while a
      // textarea exists, taken under an auto height (or it could never shrink)
      const counted = step.hasTextarea ? step.value : '';
      if (counted !== lastCounted && step.hasTextarea) measurements++;
      lastCounted = counted;

      expect.soft(measuredUnder, step.label).toEqual(Array(measurements).fill('auto'));
      const textarea = container.querySelector('textarea');
      if (step.hasTextarea) {
        expect
          .soft(textarea?.style.height, step.label)
          .toBe(`${step.value.split('\n').length * LINE_HEIGHT}px`);
      }
    });
  });
});

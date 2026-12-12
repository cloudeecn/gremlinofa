import { describe, expect, it } from 'vitest';
import { formatChatExactTime, formatChatListTime } from '../chatTime';

// Expected strings come from the same Intl options, so the tests pass in any
// locale and time zone; dates are built from local parts for the same reason.
const listFormats = {
  time: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }),
  weekday: new Intl.DateTimeFormat(undefined, { weekday: 'short' }),
  monthDay: new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }),
  fullDate: new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }),
};

describe('formatChatListTime', () => {
  it('picks time, weekday, month and day, or full date by calendar days back', () => {
    // Each `now` sits next to a boundary: a year turning over, or a week that
    // holds a daylight saving change (one each for the US and EU rules), when
    // a day is 23 or 25 hours long
    const nows: Array<[label: string, now: Date]> = [
      ['mid-December', new Date(2026, 11, 11, 14, 32)],
      ['just after midnight on Jan 2', new Date(2027, 0, 2, 0, 5)],
      ['late, two days after US spring-forward', new Date(2026, 2, 10, 23, 59)],
      ['two days after EU spring-forward', new Date(2026, 2, 31, 12, 0)],
      ['at midnight, three days after EU fall-back', new Date(2026, 9, 28, 0, 0)],
      ['four days after US fall-back', new Date(2026, 10, 5, 12, 0)],
    ];
    const daysBackList = [-400, -1, 0, 1, 6, 7, 30, 400];
    const timesOfDay = [
      [0, 0],
      [23, 59],
    ];

    const actual: Record<string, string> = {};
    const expected: Record<string, string> = {};
    for (const [nowLabel, now] of nows) {
      for (const daysBack of daysBackList) {
        for (const [hour, minute] of timesOfDay) {
          const date = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate() - daysBack,
            hour,
            minute
          );
          const kind =
            daysBack === 0
              ? 'time'
              : daysBack >= 1 && daysBack <= 6
                ? 'weekday'
                : date.getFullYear() === now.getFullYear()
                  ? 'monthDay'
                  : 'fullDate';
          const clock = `${hour}:${String(minute).padStart(2, '0')}`;
          const label = `${nowLabel}, ${daysBack} days back at ${clock}: ${kind}`;
          actual[label] = formatChatListTime(date, now);
          expected[label] = listFormats[kind].format(date);
        }
      }
    }
    expect(actual).toEqual(expected);
  });

  it('defaults `now` to the current time', () => {
    const justNow = new Date();
    expect(formatChatListTime(justNow)).toBe(listFormats.time.format(justNow));
  });
});

describe('formatChatExactTime', () => {
  it('formats the date and the time to the minute', () => {
    const date = new Date(2025, 8, 10, 15, 42);
    expect(formatChatExactTime(date)).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
    );
  });
});

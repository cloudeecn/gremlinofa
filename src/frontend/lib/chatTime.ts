// Chat lists format one date per row; building an Intl.DateTimeFormat costs
// ~40x more than calling a cached one. The default locale keeps the user's
// own clock (12/24 h) and date order.
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const monthDayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fullDateFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});
const exactFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Local calendar days from `date` to `now`; negative when `date` is later. */
function calendarDaysBefore(date: Date, now: Date): number {
  const dateMidnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const nowMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // A day across a DST change is 23 or 25 hours long
  return Math.round((nowMidnight.getTime() - dateMidnight.getTime()) / MS_PER_DAY);
}

/**
 * Short "when" for a chat list row, like a mail inbox: the time for today,
 * the weekday for the six days before, month and day for the rest of this
 * year, and the full date for older ones. A date after `now` (another
 * device's clock running ahead) gets a date, never a weekday that would read
 * as last week.
 */
export function formatChatListTime(date: Date, now: Date = new Date()): string {
  const daysBefore = calendarDaysBefore(date, now);
  if (daysBefore === 0) return timeFormat.format(date);
  if (daysBefore > 0 && daysBefore <= 6) return weekdayFormat.format(date);
  if (date.getFullYear() === now.getFullYear()) return monthDayFormat.format(date);
  return fullDateFormat.format(date);
}

/** Date and time to the minute, for the tooltip behind `formatChatListTime`. */
export function formatChatExactTime(date: Date): string {
  return exactFormat.format(date);
}

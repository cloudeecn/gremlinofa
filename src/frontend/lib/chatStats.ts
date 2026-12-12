/**
 * Cost for a chat list row: cents once a chat reaches a cent ("$1.84"),
 * four decimals below that so a cheap chat doesn't read as free
 * ("$0.0068"), and "$0.00" for no cost at all. A cost that would round to
 * "$0.0000" shows as "<$0.0001" for the same reason.
 */
export function formatChatCost(cost: number | undefined): string {
  if (!cost || cost <= 0) return '$0.00';
  // From here on two decimals round to at least $0.01; below it four
  // decimals would print "$0.0100"
  if (cost >= 0.00995) return `$${cost.toFixed(2)}`;
  if (cost < 0.00005) return '<$0.0001';
  return `$${cost.toFixed(4)}`;
}

/**
 * Context window usage for a chat list row: plain below a thousand ("950"),
 * one decimal in thousands ("41.2k"), whole thousands from 100k ("184k") to
 * keep the row narrow, and millions with one decimal ("1.2M").
 */
export function formatContextTokens(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '0';
  if (tokens < 1000) return String(Math.round(tokens));
  // Thresholds sit where the rounded value would spill into the next unit:
  // 99,950 would print "100.0k", 999,500 "1000k"
  if (tokens < 99_950) return `${(tokens / 1000).toFixed(1)}k`;
  if (tokens < 999_500) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

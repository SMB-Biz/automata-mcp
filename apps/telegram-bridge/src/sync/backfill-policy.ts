/** Zero means unlimited; a positive session cap still restricts the operator setting. */
export function historyDays(operator: number, session: number | null): number {
  const caps = [operator, session ?? 0].filter(value => value > 0)
  return caps.length ? Math.min(...caps) : 0
}
export function historyLimit(operator: number, chat: number | null): number {
  return operator === 0 ? Infinity : Math.max(operator, chat ?? 0)
}
export function insideHistory(date: number | undefined, days: number, now = Date.now()): boolean {
  return days === 0 || date === undefined || date * 1000 >= now - days * 86_400_000
}

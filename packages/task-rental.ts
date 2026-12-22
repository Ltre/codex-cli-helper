export const taskRentalPrice = 500;
const monthSeconds = 30 * 24 * 60 * 60;

export function taskRentalChanges(previous: (number | null)[], next: (number | null)[], pricedAt: number, monthlyPrice = taskRentalPrice) {
  const now = Math.floor(pricedAt / 1000);
  return Array.from({ length: Math.max(previous.length, next.length) }, (_, index) => {
    const old = Math.floor((previous[index] ?? 0) / 1000);
    const end = Math.floor((next[index] ?? 0) / 1000);
    if (old === end) return 0;
    const delta = (Math.max(end, now) - Math.max(old, now)) * monthlyPrice / monthSeconds;
    return delta >= 0 ? Math.ceil(delta) : Math.floor(delta);
  });
}

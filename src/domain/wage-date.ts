/**
 * Which trading day a paid payslip's wages may sit on.
 *
 * The money can leave the bank any day from the end of the work period up to
 * the day the payslip was recorded as paid: payslips are often marked paid in
 * Vista days after the transfer. A payment made after midnight also belongs
 * to the trading evening before, which may fall just before the period ends.
 * Never earlier, because nobody is paid for work not yet done.
 */
const DAY = 86_400_000
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10)

export function wageDateAllowed(businessDate: string, periodEnd: string, paidOn: string): boolean {
  const eveningBefore = addDays(paidOn, -1)
  const earliest = periodEnd < eveningBefore ? periodEnd : eveningBefore
  return businessDate >= earliest && businessDate <= paidOn
}

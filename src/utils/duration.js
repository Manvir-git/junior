// Human duration — "1 hour 2 minutes", never "62 minutes" or "1721min".
// Junior-wide rule: raw minute counts read like machine output; hours+minutes reads like a person.
export function fmtDuration(minutes) {
  const m = Math.round(Number(minutes) || 0)
  if (m < 1) return 'under a minute'
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`
  const h = Math.floor(m / 60)
  const rem = m % 60
  const hPart = `${h} hour${h === 1 ? '' : 's'}`
  return rem ? `${hPart} ${rem} minute${rem === 1 ? '' : 's'}` : hPart
}

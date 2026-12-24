/**
 * Zero-dependency utility function to join and merge Tailwind CSS class names
 */
export function cn(...inputs) {
  const classes = [];
  for (const input of inputs) {
    if (!input) continue;
    if (typeof input === 'string') {
      classes.push(input);
    } else if (Array.isArray(input)) {
      const nested = cn(...input);
      if (nested) classes.push(nested);
    } else if (typeof input === 'object') {
      for (const [key, value] of Object.entries(input)) {
        if (value) classes.push(key);
      }
    }
  }
  return classes.join(' ');
}

/**
 * Returns the latest completed BNN Market Call broadcast date (YYYY-MM-DD) in America/Toronto (ET).
 * Prevents evening UTC rollover (after 7:00 PM ET / 5:00 PM MST when UTC is already tomorrow)
 * from advancing the UI to tomorrow's un-aired date, and rolls weekends back to Friday.
 */
export function getLatestBroadcastDateET(d = new Date()) {
  const options = {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  };
  const parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(d);
  const getPart = (type) => parts.find((p) => p.type === type)?.value;

  const year = parseInt(getPart('year'), 10);
  const month = parseInt(getPart('month'), 10);
  const day = parseInt(getPart('day'), 10);
  const hour = parseInt(getPart('hour'), 10);

  const dateObj = new Date(Date.UTC(year, month - 1, day));
  if (hour < 13) {
    dateObj.setUTCDate(dateObj.getUTCDate() - 1);
  }

  const dayOfWeek = dateObj.getUTCDay();
  if (dayOfWeek === 6) {
    dateObj.setUTCDate(dateObj.getUTCDate() - 1);
  } else if (dayOfWeek === 0) {
    dateObj.setUTCDate(dateObj.getUTCDate() - 2);
  }
  return dateObj.toISOString().split('T')[0];
}

// Keep one formatter per purpose. An implicit local zone can change at runtime.
function zonedFormatter(locale, options) {
  let cached;
  return (date, zone) => {
    const timeZone = typeof zone === 'string' ? zone.trim() : '';
    if (timeZone) {
      try {
        if (cached?.timeZone !== timeZone) {
          const formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone });
          cached = { timeZone, formatter };
        }
        return cached.formatter.format(date);
      } catch {
        // Preserve the local fallback for invalid VIGIL_TZ or an invalid date.
      }
    }
    return null;
  };
}

const clockOptions = { hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23' };
const day = zonedFormatter('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const clock = zonedFormatter('zh-CN', clockOptions);

export function todayIsoDate(now = Date.now(), timeZone = process.env.VIGIL_TZ) {
  const date = new Date(now);
  return day(date, timeZone) ?? date.toLocaleDateString('sv-SE');
}

export function formatAuditClock(ts = Date.now(), timeZone = process.env.VIGIL_TZ) {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return '--:--';
  return clock(date, timeZone) ?? new Intl.DateTimeFormat('zh-CN', clockOptions).format(date);
}

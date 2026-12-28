// Business days for the follow-up cadence: weekdays that are not Australian
// national public holidays. State holidays and office shutdowns are not
// included; an office's own response standard can be set on the office.
// Dates are "YYYY-MM-DD" strings, handled in UTC so no time zone shifts them.

const DAY = 86_400_000;
const parse = (date) => new Date(`${date}T00:00:00Z`);
const format = (value) => value.toISOString().slice(0, 10);
const shift = (date, days) => format(new Date(parse(date).getTime() + days * DAY));
const weekday = (date) => parse(date).getUTCDay();

export function isDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(parse(value).getTime()) && format(parse(value)) === value;
}

// The local calendar date of a moment.
export function dateOf(milliseconds) {
  const local = new Date(milliseconds);
  const two = (number) => String(number).padStart(2, "0");
  return `${local.getFullYear()}-${two(local.getMonth() + 1)}-${two(local.getDate())}`;
}

// Gregorian Easter Sunday (Meeus/Jones/Butcher).
function easterSunday(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function nationalHolidays(year) {
  const easter = easterSunday(year);
  const days = new Set([shift(easter, -2), shift(easter, 1), `${year}-04-25`]);
  // A holiday on a weekend is observed on the next weekday not already taken.
  for (const date of [`${year}-01-01`, `${year}-01-26`, `${year}-12-25`, `${year}-12-26`]) {
    days.add(date);
    if (weekday(date) !== 0 && weekday(date) !== 6) continue;
    let observed = date;
    do observed = shift(observed, 1); while ([0, 6].includes(weekday(observed)) || days.has(observed) || observed === `${year}-12-26`);
    days.add(observed);
  }
  return days;
}

export function isBusinessDay(date) {
  return ![0, 6].includes(weekday(date)) && !nationalHolidays(Number(date.slice(0, 4))).has(date);
}

export function addBusinessDays(date, count) {
  let at = date;
  for (let left = count; left > 0;) {
    at = shift(at, 1);
    if (isBusinessDay(at)) left -= 1;
  }
  return at;
}

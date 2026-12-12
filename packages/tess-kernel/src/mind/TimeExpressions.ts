// oxlint-disable effecttsgo/global-date -- Calendar math on given epoch ms; never reads the clock.
// Deterministic time handling: relative dates become absolute when a memory is written, and a date
// a question names becomes a retrieval window. UTC calendar days throughout.
const DAY = 86_400_000;
const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  couple: 2,
  few: 3,
};

const startOfDay = (ms: number) => Math.floor(ms / DAY) * DAY;
const fmt = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]![0]!.toUpperCase()}${MONTHS[d.getUTCMonth()]!.slice(1, 3)} ${d.getUTCFullYear()}`;
};
const fmtMonth = (ms: number) => {
  const d = new Date(ms);
  const m = MONTHS[d.getUTCMonth()]!;
  return `${m[0]!.toUpperCase()}${m.slice(1)} ${d.getUTCFullYear()}`;
};
const addMonths = (ms: number, n: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1);
};
const weekStart = (ms: number) => startOfDay(ms) - new Date(ms).getUTCDay() * DAY;
const num = (word: string) => NUMBERS[word.toLowerCase()] ?? Number(word);

export interface TimeWindow {
  readonly from: number;
  readonly to: number;
  /** The phrase that set the window. */
  readonly phrase: string;
}

type Resolver = (m: RegExpExecArray, at: number) => TimeWindow | null;

const window = (from: number, to: number, phrase: string): TimeWindow => ({ from, to, phrase });

const RELATIVE: ReadonlyArray<readonly [RegExp, Resolver]> = [
  [/\b(yesterday|last night)\b/gi, (m, at) => window(startOfDay(at) - DAY, startOfDay(at), m[0])],
  [
    /\b(today|tonight|this morning|this afternoon|this evening)\b/gi,
    (m, at) => window(startOfDay(at), startOfDay(at) + DAY, m[0]),
  ],
  [/\btomorrow\b/gi, (m, at) => window(startOfDay(at) + DAY, startOfDay(at) + 2 * DAY, m[0])],
  [
    /\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|a couple of|a few) (day|week|month|year)s? ago\b/gi,
    (m, at) => {
      const n = num(m[1]!.replace(/^a (couple|few) of$/i, "$1").replace(/^a (couple|few)$/i, "$1"));
      if (!Number.isFinite(n)) return null;
      const unit = m[2]!.toLowerCase();
      if (unit === "day") {
        const d = startOfDay(at) - n * DAY;
        return window(d, d + DAY, m[0]);
      }
      if (unit === "week") {
        const d = weekStart(at) - n * 7 * DAY;
        return window(d, d + 7 * DAY, m[0]);
      }
      if (unit === "month") return window(addMonths(at, -n), addMonths(at, -n + 1), m[0]);
      const y = new Date(at).getUTCFullYear() - n;
      return window(Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1), m[0]);
    },
  ],
  [
    /\b(last|this|next) (week|weekend|month|year)\b/gi,
    (m, at) => {
      const shift = { last: -1, this: 0, next: 1 }[m[1]!.toLowerCase() as "last"]!;
      const unit = m[2]!.toLowerCase();
      if (unit === "week") {
        const d = weekStart(at) + shift * 7 * DAY;
        return window(d, d + 7 * DAY, m[0]);
      }
      if (unit === "weekend") {
        const sat = weekStart(at) + 6 * DAY + shift * 7 * DAY;
        return window(sat, sat + 2 * DAY, m[0]);
      }
      if (unit === "month") return window(addMonths(at, shift), addMonths(at, shift + 1), m[0]);
      const y = new Date(at).getUTCFullYear() + shift;
      return window(Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1), m[0]);
    },
  ],
  [
    /\b(last|this past|this|next|on) (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi,
    (m, at) => {
      const target = WEEKDAYS.indexOf(m[2]!.toLowerCase());
      const today = new Date(at).getUTCDay();
      const which = m[1]!.toLowerCase();
      let delta: number;
      if (which === "next") delta = ((target - today + 7) % 7 || 7) + 0;
      else if (which === "this") delta = target - today;
      else delta = -((today - target + 7) % 7 || 7);
      const d = startOfDay(at) + delta * DAY;
      return window(d, d + DAY, m[0]);
    },
  ],
];

const MONTH_RE = MONTHS.map((m) => `${m}|${m.slice(0, 3)}`).join("|");
const monthIndex = (word: string) =>
  MONTHS.findIndex((m) => m.startsWith(word.toLowerCase().slice(0, 3)));
const ABSOLUTE: ReadonlyArray<readonly [RegExp, Resolver]> = [
  [
    new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH_RE}),? (\d{4})\b`, "gi"),
    (m) => {
      const d = Date.UTC(Number(m[3]), monthIndex(m[2]!), Number(m[1]));
      return window(d, d + DAY, m[0]);
    },
  ],
  [
    new RegExp(String.raw`\b(${MONTH_RE}) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b`, "gi"),
    (m) => {
      const d = Date.UTC(Number(m[3]), monthIndex(m[1]!), Number(m[2]));
      return window(d, d + DAY, m[0]);
    },
  ],
  [
    /\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/g,
    (m) => {
      const d = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return window(d, d + DAY, m[0]);
    },
  ],
  [
    new RegExp(String.raw`\b(?:in |during |of )?(${MONTH_RE}),? (\d{4})\b`, "gi"),
    (m) => {
      const d = Date.UTC(Number(m[2]), monthIndex(m[1]!), 1);
      return window(d, addMonths(d, 1), m[0]);
    },
  ],
  [
    /\b(?:in|during|of) (\d{4})\b/gi,
    (m) => window(Date.UTC(Number(m[1]), 0, 1), Date.UTC(Number(m[1]) + 1, 0, 1), m[0]),
  ],
];

/**
 * Writes the absolute date after each relative one, so a memory read months later still says when:
 * "I went yesterday" said on 8 May 2023 → "I went yesterday (7 May 2023)".
 */
export function annotateRelativeDates(text: string, at: number): string {
  let out = text;
  for (const [re, resolve] of RELATIVE)
    out = out.replace(re, (...args) => {
      const match = Object.assign(args.slice(0, -2), {
        index: args.at(-2) as number,
        input: out,
      }) as unknown as RegExpExecArray;
      const w = resolve(match, at);
      if (!w) return match[0];
      const span = w.to - w.from;
      const label =
        span <= DAY
          ? fmt(w.from)
          : span <= 7 * DAY + DAY
            ? `week of ${fmt(w.from)}`
            : span <= 31 * DAY
              ? fmtMonth(w.from)
              : String(new Date(w.from).getUTCFullYear());
      return `${match[0]} (${label})`;
    });
  return out;
}

/** The period a question asks about, if it names one; absolute dates win over relative ones. */
export function queryTimeWindow(query: string, now: number): TimeWindow | null {
  for (const [re, resolve] of [...ABSOLUTE, ...RELATIVE]) {
    re.lastIndex = 0;
    const m = re.exec(query);
    if (m) {
      const w = resolve(m, now);
      if (w && w.to > w.from) return w;
    }
  }
  return null;
}

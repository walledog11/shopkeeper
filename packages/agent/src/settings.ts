import {
  BUSINESS_HOURS_DAYS,
  parseStoredOrgSettingsPatch,
} from "./settings-parser.js";
import type {
  BusinessHoursDay,
  OrgSettings,
  OrgSettingsPatch,
} from "./types.js";

export {
  BRAND_VOICE_MAX_CHARS,
  MAX_DAILY_LLM_SPEND_CAP_USD,
  OrgSettingsValidationError,
  parseOrgSettingsPatch,
  type OrgSettingsValidationIssue,
} from "./settings-parser.js";
export type { OrgSettingsPatch } from "./types.js";
export { VOICE_TRAITS, voiceGuidance, type VoiceTraitId, type VoiceTraits } from "./voice-traits.js";

export type AutonomyTier = NonNullable<OrgSettings["autonomyTier"]>;
export type AutoExecuteMode = NonNullable<OrgSettings["autoExecuteMode"]>;
export type BusinessHoursSettings = Pick<
  OrgSettings,
  | "businessHoursEnabled"
  | "businessHoursDays"
  | "businessHoursStart"
  | "businessHoursEnd"
> & StoreTimeZoneSettings;

type StoreTimeZoneSettings = {
  [K in "businessHoursTimezone" | "businessHoursTimezoneOffset" | "digestTimezone" | "digestTimezoneOffset"]?: unknown;
};

export const AUTONOMY_OVERRIDE_PATHS = [
  "maxRefundAmount",
  "blockCancellations",
  "blockCustomLineItems",
  "toolsEnabled.action",
  "toolsEnabled.communication",
  "toolsEnabled.internal",
  "toolsEnabled.read",
] as const;

export type AutonomyOverridePath = typeof AUTONOMY_OVERRIDE_PATHS[number];

/** Fixed product name for the support agent — not merchant-configurable. */
export const AGENT_DISPLAY_NAME = "Shopkeeper";

export const AGENT_SETTINGS_DEFAULTS: OrgSettings = {
  aiContext: "",
  brandVoice: "",
  agentName: AGENT_DISPLAY_NAME,
  autoPlanOnOpen: true,
  toolsEnabled: {
    action: true,
    communication: true,
    internal: true,
    read: true,
  },
  maxRefundAmount: null,
  dailyRefundCap: null,
  dailyLLMSpendCapUsd: null,
  blockCancellations: false,
  blockCustomLineItems: false,
  damageEvidence: "photo_required",
  maxIterations: 10,
  digestEnabled: false,
  digestFrequency: "daily",
  digestHour: 8,
  digestSecondHour: 17,
  digestDays: "every_day",
  digestTimezoneOffset: 0,
  businessHoursEnabled: false,
  businessHoursStart: 9,
  businessHoursEnd: 17,
  businessHoursDays: ["mon", "tue", "wed", "thu", "fri"],
  businessHoursTimezoneOffset: 0,
  autoAckMessage: "Thanks for reaching out! We're currently outside business hours and will get back to you soon.",
  spamFilterEnabled: true,
  autonomyTier: "guarded",
};

export const TIER_DEFAULTS: Record<AutonomyTier, Partial<OrgSettings>> = {
  // "Show me every reply first": the same tools and refund limit as the
  // default, because the merchant's answer is only about replies.
  // `decideAutonomy` holds every plan in this tier for them, replies included.
  watch: {
    maxRefundAmount: 50,
  },
  guarded: {
    maxRefundAmount: 50,
  },
  trusted: {
    maxRefundAmount: 100,
  },
};

// Tiers whose plans the classifier may surface as auto_execute, subject to
// per-call caps and other static policy checks.
export const TIERS_THAT_AUTO_EXECUTE: ReadonlySet<AutonomyTier> = new Set<AutonomyTier>([
  "trusted",
]);

export function normalizeStoredOrgSettings(value: unknown): OrgSettingsPatch {
  const normalized = parseStoredOrgSettingsPatch(value);
  const start = normalized.businessHoursStart ?? AGENT_SETTINGS_DEFAULTS.businessHoursStart;
  const end = normalized.businessHoursEnd ?? AGENT_SETTINGS_DEFAULTS.businessHoursEnd;
  if (normalized.businessHoursEnabled === true && !isValidBusinessHoursWindow(start, end)) {
    delete normalized.businessHoursStart;
    delete normalized.businessHoursEnd;
  }
  return normalized;
}

export function resolveAutoExecuteMode(settings: unknown): AutoExecuteMode {
  const normalized = normalizeStoredOrgSettings(settings);
  return normalized.autoExecuteMode ?? "off";
}

export function resolveAgentSettings(settings: unknown): OrgSettings {
  const base = normalizeStoredOrgSettings(settings);
  const requested = base.autonomyTier;
  const tier: AutonomyTier = requested && requested in TIER_DEFAULTS ? requested : "guarded";
  const tierDefaults = TIER_DEFAULTS[tier];
  return {
    ...AGENT_SETTINGS_DEFAULTS,
    ...tierDefaults,
    ...base,
    autonomyTier: tier,
    toolsEnabled: {
      ...AGENT_SETTINGS_DEFAULTS.toolsEnabled,
      ...(tierDefaults.toolsEnabled ?? {}),
      ...(base.toolsEnabled ?? {}),
    },
    agentName: AGENT_DISPLAY_NAME,
  };
}

export function isValidBusinessHoursWindow(start: number, end: number): boolean {
  return start !== end;
}

export function offsetToIanaFallback(offset: number): string {
  const rounded = Math.max(-12, Math.min(14, Math.round(offset)));
  if (rounded === 0) return "UTC";
  return `Etc/GMT${rounded > 0 ? "-" : "+"}${Math.abs(rounded)}`;
}

/**
 * The store's one timezone. Business hours and the briefing each keep a copy,
 * which the dashboard edits as a single field and saves to both; every reader
 * asks here so hours, briefing and greetings can never run on different clocks.
 * The briefing's copy wins: onboarding captures it from the merchant's browser,
 * while an older Configure page saved a guessed business-hours zone.
 */
export function storeTimeZone(settings: StoreTimeZoneSettings): string {
  for (const zone of [settings.digestTimezone, settings.businessHoursTimezone]) {
    if (typeof zone === "string" && zone.trim()) return zone.trim();
  }
  const offset = [settings.digestTimezoneOffset, settings.businessHoursTimezoneOffset]
    .find((value): value is number => typeof value === "number" && Number.isFinite(value));
  return offsetToIanaFallback(offset ?? 0);
}

/** The merchant's date and time, in the store's timezone. */
export function merchantLocalTime(settings: StoreTimeZoneSettings, now: Date): string {
  const zone = storeTimeZone(settings);
  const format = (timeZone: string) => new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(now);
  try {
    return `${format(zone)} (${zone})`;
  } catch {
    // Invalid timeZone — fall back to UTC, as localHourAndDay does.
    return `${format("UTC")} (UTC)`;
  }
}

export interface StoreCalendarDate {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
}

/** The store's calendar date at `now`. */
export function storeCalendarDate(timeZone: string, now: Date): StoreCalendarDate {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(now);
    const part = (type: string) => Number(parts.find(entry => entry.type === type)?.value);
    return { year: part("year"), month: part("month"), day: part("day") };
  } catch {
    // Invalid timeZone — fall back to UTC, as localHourAndDay does.
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate() };
  }
}

/** The instant a calendar date begins in the store's timezone. */
export function storeDateStart(timeZone: string, date: StoreCalendarDate): Date {
  return storeLocalInstant(timeZone, date, { hour: 0, minute: 0 });
}

/** The instant a local date and time occurs in the store's timezone. */
export function storeLocalInstant(
  timeZone: string,
  date: StoreCalendarDate,
  time: { hour: number; minute: number },
): Date {
  const localAsUtc = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  // A zone's offset can change across a daylight-saving switch, so it is
  // measured again at the first estimate of the local time.
  const estimate = localAsUtc - zoneOffsetMs(timeZone, localAsUtc);
  return new Date(localAsUtc - zoneOffsetMs(timeZone, estimate));
}

function zoneOffsetMs(timeZone: string, instant: number): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(instant);
    const part = (type: string) => Number(parts.find(entry => entry.type === type)?.value);
    const local = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
    return local - Math.floor(instant / 1000) * 1000;
  } catch {
    return 0;
  }
}

export function localHourAndDay(timeZone: string, now: Date): { hour: number; day: BusinessHoursDay } {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      weekday: "short",
      hour12: false,
    }).formatToParts(now);
    const rawHour = Number.parseInt(parts.find(part => part.type === "hour")?.value ?? "0", 10);
    const day = parts.find(part => part.type === "weekday")?.value.toLowerCase().slice(0, 3);
    return {
      hour: ((rawHour % 24) + 24) % 24,
      day: BUSINESS_HOURS_DAYS.includes(day as BusinessHoursDay) ? day as BusinessHoursDay : "sun",
    };
  } catch {
    return {
      hour: now.getUTCHours(),
      day: BUSINESS_HOURS_DAYS[now.getUTCDay() === 0 ? 6 : now.getUTCDay() - 1],
    };
  }
}

export function localGreeting(timeZone: string, now = new Date()): string {
  const { hour } = localHourAndDay(timeZone, now);
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export function isWithinBusinessHours(settings: BusinessHoursSettings, now = new Date()): boolean {
  if (!settings.businessHoursEnabled) return true;
  if (!isValidBusinessHoursWindow(settings.businessHoursStart, settings.businessHoursEnd)) return false;

  const { hour, day } = localHourAndDay(storeTimeZone(settings), now);
  const dayIndex = BUSINESS_HOURS_DAYS.indexOf(day);
  const previousDay = BUSINESS_HOURS_DAYS[(dayIndex + BUSINESS_HOURS_DAYS.length - 1) % BUSINESS_HOURS_DAYS.length];

  if (settings.businessHoursStart < settings.businessHoursEnd) {
    return settings.businessHoursDays.includes(day)
      && hour >= settings.businessHoursStart
      && hour < settings.businessHoursEnd;
  }

  return (
    settings.businessHoursDays.includes(day) && hour >= settings.businessHoursStart
  ) || (
    settings.businessHoursDays.includes(previousDay) && hour < settings.businessHoursEnd
  );
}

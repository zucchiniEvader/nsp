import { computed, locale as nshSystemLocale, signal, Storage } from "nsh";

export type LocalePreference = "system" | "zh" | "en";
export type ResolvedLocale = "zh" | "en";

const STORAGE_LOCALE = "nsp.locale.v1";

function parseLocaleTag(tag: string | null | undefined): ResolvedLocale {
  const lower = (tag ?? "").trim().toLowerCase();
  if (
    lower === "zh" ||
    lower.startsWith("zh-") ||
    lower.startsWith("zh_") ||
    lower.startsWith("cmn") ||
    lower.startsWith("yue")
  ) {
    return "zh";
  }
  return "en";
}

type SystemLocaleDetector = () => ResolvedLocale;

let customDetector: SystemLocaleDetector | null = null;

function detectSystemLocaleNow(): ResolvedLocale {
  if (customDetector) {
    try {
      return customDetector();
    } catch {
      // Fall through to NSH locale()
    }
  }
  try {
    return parseLocaleTag(nshSystemLocale());
  } catch {
    return "en";
  }
}

class I18nStore {
  readonly preference = signal<LocalePreference>("system");
  readonly detectedOverride = signal<ResolvedLocale | null>(null);
  readonly systemLocale = computed<ResolvedLocale>(() => {
    const override = this.detectedOverride();
    if (override) return override;
    return parseLocaleTag(nshSystemLocale());
  });
  readonly locale = computed<ResolvedLocale>(() => {
    const pref = this.preference();
    return pref === "system" ? this.systemLocale() : pref;
  });

  private initialized = false;

  /** Registers a native desktop locale detector (e.g. macOS AppleLanguages / NSP_LOCALE_OVERRIDE). */
  registerSystemLocaleDetector(detector: SystemLocaleDetector): void {
    customDetector = detector;
    this.detectedOverride.set(detectSystemLocaleNow());
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (customDetector) {
      this.detectedOverride.set(detectSystemLocaleNow());
    }
    try {
      const saved = await Storage.getItem(STORAGE_LOCALE);
      if (saved === "system" || saved === "zh" || saved === "en") {
        this.preference.set(saved);
      }
    } catch {
      // Keep default `"system"` preference
    }
  }

  setPreference(next: LocalePreference): void {
    this.preference.set(next);
    Storage.setItem(STORAGE_LOCALE, next).catch(() => {});
  }
}

export const i18n = new I18nStore();

/** Reactive check for Simplified Chinese UI locale. */
export function isZh(): boolean {
  return i18n.locale() === "zh";
}

/** Reactive bilingual selector — reads `i18n.locale()` so any UI text updates live with zero reload. */
export function bi(en: string, zh: string): string {
  return i18n.locale() === "zh" ? zh : en;
}

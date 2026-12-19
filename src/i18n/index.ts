import { computed, signal, Storage } from "nsh";
import { Workspace } from "nsp-native";

export type LocalePreference = "system" | "zh" | "en";
export type ResolvedLocale = "zh" | "en";

const STORAGE_LOCALE = "nsp.locale.v1";

function detectInitialSystemLocale(): ResolvedLocale {
  try {
    const detected = Workspace.systemLocale();
    return detected === "zh" ? "zh" : "en";
  } catch {
    return "en";
  }
}

class I18nStore {
  readonly preference = signal<LocalePreference>("system");
  readonly systemLocale = signal<ResolvedLocale>(detectInitialSystemLocale());
  readonly locale = computed<ResolvedLocale>(() => {
    const pref = this.preference();
    return pref === "system" ? this.systemLocale() : pref;
  });

  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.systemLocale.set(detectInitialSystemLocale());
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

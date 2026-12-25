import { t, detectLocale, type TranslationKey } from "@ygdria/workspace-ui/i18n";
export const locale = detectLocale();
export const tr = (key: TranslationKey) => t(locale, key);

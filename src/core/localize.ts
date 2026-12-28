//
// localize.ts
//
// Which language a survey is shown in, its text in that language, and the
// card's own words to match (API-CONTRACT §Languages). Resolved once per
// presentation and used for everything about it: the text, the buttons and
// screen-reader labels, the direction, the thank-you, and `surveyLanguage` on
// the impression and the response. Port of iOS `Survey.localized(for:)`.
//

import { matchLanguage, normalizeLanguage } from "./locale";
import { isRtlLanguage, labelLanguage, surveyString } from "./strings";
import type { SHIPPED_LANGUAGES, SurveyStringKey } from "./strings";
import type { Question, QuestionConfig, Survey, SurveyTranslation } from "./types";

export type ShippedLanguage = (typeof SHIPPED_LANGUAGES)[number];

/** The card's own words (buttons, screen-reader labels, defaults) in one
 *  shipped language, and the direction the card lays out in. */
export interface SurveyLabels {
  /** One of the shipped languages. */
  language: ShippedLanguage;
  /** Arabic and Hebrew lay the card out right to left. */
  rtl: boolean;
  /** The direction the card is laid out in: `"rtl"` for Arabic and Hebrew,
   *  `"ltr"` for any other known language. `null` when the language the survey
   *  is shown in isn't known (no translations and no source language): the card
   *  then sets no direction and follows the app's, as it always has. */
  dir: "rtl" | "ltr" | null;
  /** A built-in word, with `{placeholders}` filled in from `vars`. */
  text(key: SurveyStringKey, vars?: Record<string, string | number>): string;
}

/** The card's words for a survey shown in `shown`: the closest shipped
 *  language, English when none fits or it's unknown. */
export function surveyLabels(shown: string | null | undefined): SurveyLabels {
  const language = labelLanguage(shown);
  // From the shown language, not the words' language: Persian text gets a right-to-left card
  // with English buttons.
  const rtl = isRtlLanguage(shown);
  const dir = normalizeLanguage(shown) ? (rtl ? "rtl" : "ltr") : null;
  return { language, rtl, dir, text: (key, vars) => surveyString(language, key, vars) };
}

/** English words, direction not set: what a card shows when it isn't given
 *  labels. */
export const ENGLISH_LABELS: SurveyLabels = surveyLabels(null);

/** A survey ready to show to one user. */
export interface LocalizedSurvey {
  /** The survey with translated text over the source. Question ids and option
   *  values are unchanged, so answers are the same whatever language was shown. */
  survey: Survey;
  /** The language the text is shown in: a translation, or the survey's
   *  `sourceLanguage` (null when that isn't known and nothing matched). */
  language: string | null;
  labels: SurveyLabels;
}

/** The languages a survey can be shown in: its source first, then its
 *  translations in sorted order. */
export function availableLanguages(survey: Survey): string[] {
  const out: string[] = [];
  if (survey.sourceLanguage) out.push(survey.sourceLanguage);
  out.push(...Object.keys(survey.translations ?? {}).sort());
  return out;
}

/** `survey` for a user whose languages are `preferred` (most preferred first). */
export function localizeSurvey(survey: Survey, preferred: readonly (string | null | undefined)[]): LocalizedSurvey {
  const source = survey.sourceLanguage ?? null;
  const picked = matchLanguage(preferred, availableLanguages(survey));
  const language = picked ?? source;
  const labels = surveyLabels(language);
  const translation = picked !== null && picked !== source ? survey.translations?.[picked] : undefined;
  if (!translation) return { survey, language, labels };
  return { survey: applyTranslation(survey, translation), language: picked, labels };
}

/** Translated text when it has any, else the source. */
function pick(translated: string | undefined, source: string): string;
function pick(translated: string | undefined, source: string | undefined): string | undefined;
function pick(translated: string | undefined, source: string | undefined): string | undefined {
  return typeof translated === "string" && translated.trim() !== "" ? translated : source;
}

function applyTranslation(survey: Survey, t: SurveyTranslation): Survey {
  const questions = survey.questions.map((q): Question => {
    const qt = t.questions?.[q.id];
    if (!qt) return q;
    const c = q.config;
    let config: QuestionConfig;
    switch (c.kind) {
      case "scale":
        config = { ...c, minLabel: pick(qt.minLabel, c.minLabel), maxLabel: pick(qt.maxLabel, c.maxLabel) };
        break;
      case "emoji":
        config = { ...c, options: c.options.map((o) => ({ ...o, label: pick(qt.options?.[o.value], o.label) })) };
        break;
      case "singleChoice":
        config = { ...c, options: c.options.map((o) => ({ ...o, label: pick(qt.options?.[o.value], o.label) })) };
        break;
      case "openText":
        config = { ...c, placeholder: pick(qt.placeholder, c.placeholder) };
        break;
      default:
        config = c;
    }
    return { ...q, prompt: pick(qt.prompt, q.prompt), config };
  });
  return { ...survey, questions, successMessage: pick(t.successMessage, survey.successMessage ?? undefined) ?? null };
}

/** The device's language as the JS runtime reports it: the locale `Intl`
 *  resolves to (Hermes and JSC read it from the OS). One entry, or none when the
 *  runtime was built without `Intl`. The React Native layer reads the full,
 *  ordered list where the platform exposes it (iOS) and passes it to the client
 *  as `deviceLanguages`. */
export function deviceLanguages(): string[] {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    return locale ? [locale] : [];
  } catch {
    return [];
  }
}

//
// core
//
// The survey engine: on-device trigger evaluation, deterministic sampling,
// frequency caps, the config cache and offline ingest. A port of the iOS SDK's
// runtime; the wire contract and the cross-platform rules (FNV-1a sampling,
// trigger sequencing, eligibility order) must stay identical to iOS. No UI and
// no React Native imports: `MicroSurveys` wires it to the device.
//

export { createClient, MicroSurveysClient } from "./client";
export type { CreateClientOptions, ActiveSurvey } from "./client";
export { IdentityStore } from "./identity";
export { EventCounter } from "./eventCounter";
export type { EventCount } from "./eventCounter";
export { SDK_VERSION } from "./version";
export { debugKey } from "./debug";
export type { DebugEntry } from "./debug";
export type { Decision, DecisionReason } from "./triggerEngine";
export type { AnalyticsIdentity } from "./identity";
export { memoryStorage, STORAGE_KEY_PREFIX } from "./storage";
export type { KeyValueStorage } from "./storage";
export { parseConfig, endUserIdOf } from "./types";
export { thanksDurationMs, thanksMessage, DEFAULT_SUCCESS_MESSAGE } from "./thanks";
export { localizeSurvey, surveyLabels, deviceLanguages, availableLanguages, ENGLISH_LABELS } from "./localize";
export type { LocalizedSurvey, SurveyLabels, ShippedLanguage } from "./localize";
export { normalizeLanguage, matchLanguage } from "./locale";
export { SHIPPED_LANGUAGES, RTL_LANGUAGES } from "./strings";
export type {
  Json,
  JsonObject,
  QuestionType,
  QuestionConfig,
  EmojiOption,
  ChoiceOption,
  Question,
  Trigger,
  Survey,
  SurveyTranslation,
  SurveyTranslations,
  QuestionTranslation,
  SuccessPace,
  SDKConfig,
  ProjectTheme,
  DeviceContext,
  Identity,
  AnswerValue,
  SurveyAnswer,
  SurveyResult,
} from "./types";

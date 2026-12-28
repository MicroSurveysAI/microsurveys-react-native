import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import cases from "./locale-cases.json";
import { matchLanguage, normalizeLanguage } from "../src/core/locale";
import { SHIPPED_LANGUAGES, SURVEY_STRINGS, labelLanguage } from "../src/core/strings";
import { ENGLISH_LABELS, localizeSurvey, surveyLabels } from "../src/core/localize";
import { thanksDurationMs, thanksMessage } from "../src/core/thanks";
import { createClient } from "../src/core/client";
import { memoryStorage } from "../src/core/storage";
import { parseConfig } from "../src/core/types";
import type { Survey, SurveyResult } from "../src/core/types";

// Multi-language surveys (API-CONTRACT §Languages). The matching cases are shared
// with every MicroSurveys SDK, so each one picks the same language.

describe("shared locale cases", () => {
  it.each(cases.normalize)("normalize($tag) → $expect", ({ tag, expect: want }) => {
    expect(normalizeLanguage(tag)).toBe(want);
  });

  it.each(cases.match)("match($prefs, $available) → $expect", ({ prefs, available, expect: want }) => {
    expect(matchLanguage(prefs, available)).toBe(want);
  });

  it.each(cases.labels)("labelLanguage($shown) → $expect", ({ shown, expect: want }) => {
    expect(labelLanguage(shown)).toBe(want);
  });

  it("ships every word in every language", () => {
    const keys = Object.keys(SURVEY_STRINGS.en).sort();
    for (const lang of SHIPPED_LANGUAGES) {
      expect(Object.keys(SURVEY_STRINGS[lang]).sort(), lang).toEqual(keys);
      for (const key of keys) expect(SURVEY_STRINGS[lang][key as keyof typeof SURVEY_STRINGS.en].trim(), `${lang}.${key}`).not.toBe("");
    }
  });
});

// The demo survey: written in English, with Brazilian Portuguese and Arabic added.
const RAW_SURVEY = {
  id: "svy_lang",
  name: "Languages",
  successMessage: "Thanks for helping Juniper grow!",
  sourceLanguage: "en",
  questions: [
    { id: "q1", order: 0, type: "CES", prompt: "How easy was it to check out today?", required: true,
      config: { min: 1, max: 7, minLabel: "Very difficult", maxLabel: "Very easy" } },
    { id: "q2", order: 1, type: "SINGLE_CHOICE", prompt: "Who are the plants for?", required: true,
      config: { options: [{ value: "me", label: "Me" }, { value: "gift", label: "A gift" }, { value: "office", label: "My office" }] } },
    { id: "q3", order: 2, type: "CSAT_EMOJI", prompt: "How do you feel?", required: true,
      config: { options: [{ value: "1", emoji: "🙁", label: "Bad" }, { value: "2", emoji: "😍", label: "Great" }] } },
    { id: "q4", order: 3, type: "OPEN_TEXT", prompt: "Anything else?", required: false, config: { placeholder: "Type here…", maxLength: 200 } },
  ],
  translations: {
    "pt-BR": {
      successMessage: "Obrigado por ajudar a Juniper a crescer!",
      questions: {
        q1: { prompt: "Quão fácil foi finalizar a compra hoje?", minLabel: "Muito difícil", maxLabel: "Muito fácil" },
        q2: { prompt: "Para quem são as plantas?", options: { me: "Para mim", gift: "Um presente", office: "Meu escritório" } },
        q3: { prompt: "Como você se sente?", options: { "1": "Ruim", "2": "Ótimo" } },
        q4: { prompt: "Mais alguma coisa?", placeholder: "Digite aqui…" },
      },
    },
    ar: {
      successMessage: "شكرًا لمساعدتك جونيبر على النمو!",
      questions: {
        q1: { prompt: "ما مدى سهولة إتمام الشراء اليوم؟", minLabel: "صعب جدًا", maxLabel: "سهل جدًا" },
        // Blank text falls back to the source.
        q2: { prompt: "   ", options: { me: "لي", gift: "هدية", office: "" } },
      },
    },
  },
};

function parsedSurvey(raw: Record<string, unknown> = RAW_SURVEY): Survey {
  return parseConfig(JSON.stringify({ projectId: "p1", surveys: [raw] }))!.surveys[0]!;
}

/** Everything that identifies an answer: question ids and types, option values. */
function answerShape(s: Survey) {
  return s.questions.map((q) => ({
    id: q.id,
    type: q.type,
    values: "options" in q.config ? q.config.options.map((o) => o.value) : [],
    range: q.config.kind === "scale" ? [q.config.min, q.config.max] : null,
  }));
}

describe("parsing translations", () => {
  it("keeps sourceLanguage and translations through parseConfig", () => {
    const s = parsedSurvey();
    expect(s.sourceLanguage).toBe("en");
    expect(Object.keys(s.translations ?? {}).sort()).toEqual(["ar", "pt-BR"]);
    expect(s.translations?.["pt-BR"]?.questions?.q2?.options?.gift).toBe("Um presente");
  });

  it("loads a config cached before languages existed", () => {
    const { sourceLanguage: _s, translations: _t, ...old } = RAW_SURVEY;
    const s = parsedSurvey(old);
    expect(s.sourceLanguage).toBeNull();
    expect(s.translations).toBeNull();
    const shown = localizeSurvey(s, ["pt-BR"]);
    expect(shown.survey).toBe(s);
    expect(shown.language).toBeNull();
    expect(shown.labels.language).toBe("en");
  });

  it("drops malformed entries and fields without failing the survey", () => {
    const s = parsedSurvey({
      ...RAW_SURVEY,
      translations: {
        fr: "not an object",
        de: [1, 2],
        es: { successMessage: 42, questions: { q1: "x", q2: { prompt: ["no"], options: { me: "Yo", gift: 7 } } } },
        it: { questions: "nope" },
      },
    });
    expect(s.questions).toHaveLength(4);
    expect(Object.keys(s.translations ?? {}).sort()).toEqual(["es", "it"]);
    const es = s.translations!.es!;
    expect(es.successMessage).toBeUndefined();
    expect(es.questions?.q1).toBeUndefined();
    expect(es.questions?.q2).toEqual({ options: { me: "Yo" } });
    expect(s.translations!.it!.questions).toBeUndefined();

    const shown = localizeSurvey(s, ["es"]).survey;
    expect(shown.questions[1]!.prompt).toBe("Who are the plants for?");
    expect(shown.questions[1]!.config).toMatchObject({ options: [{ value: "me", label: "Yo" }, { value: "gift", label: "A gift" }, { value: "office", label: "My office" }] });
  });

  it("ignores a translations value that isn't an object", () => {
    expect(parsedSurvey({ ...RAW_SURVEY, translations: "x" }).translations).toBeNull();
    expect(parsedSurvey({ ...RAW_SURVEY, translations: ["x"] }).translations).toBeNull();
  });
});

describe("localizeSurvey", () => {
  const survey = parsedSurvey();

  it("overlays a translation's text", () => {
    const { survey: pt, language, labels } = localizeSurvey(survey, ["pt-BR"]);
    expect(language).toBe("pt-BR");
    expect(labels.language).toBe("pt-BR");
    expect(labels.rtl).toBe(false);
    expect(pt.questions.map((q) => q.prompt)).toEqual([
      "Quão fácil foi finalizar a compra hoje?",
      "Para quem são as plantas?",
      "Como você se sente?",
      "Mais alguma coisa?",
    ]);
    expect(pt.questions[0]!.config).toMatchObject({ minLabel: "Muito difícil", maxLabel: "Muito fácil" });
    expect(pt.questions[1]!.config).toMatchObject({ options: [{ label: "Para mim" }, { label: "Um presente" }, { label: "Meu escritório" }] });
    expect(pt.questions[2]!.config).toMatchObject({ options: [{ label: "Ruim", emoji: "🙁" }, { label: "Ótimo", emoji: "😍" }] });
    expect(pt.questions[3]!.config).toMatchObject({ placeholder: "Digite aqui…", maxLength: 200 });
    expect(pt.successMessage).toBe("Obrigado por ajudar a Juniper a crescer!");
  });

  it("matches a regional variant to the closest translation", () => {
    expect(localizeSurvey(survey, ["pt-PT"]).language).toBe("pt-BR");
    expect(localizeSurvey(survey, ["de-DE", "ar-EG"]).language).toBe("ar");
  });

  it("falls back to the source text for blank or missing translations", () => {
    const { survey: ar, labels } = localizeSurvey(survey, ["ar"]);
    expect(labels.rtl).toBe(true);
    expect(ar.questions[1]!.prompt).toBe("Who are the plants for?");
    expect(ar.questions[1]!.config).toMatchObject({ options: [{ label: "لي" }, { label: "هدية" }, { label: "My office" }] });
    // q3 and q4 have no Arabic: as written.
    expect(ar.questions[2]).toEqual(survey.questions[2]);
    expect(ar.questions[3]).toEqual(survey.questions[3]);
  });

  it("never changes ids or option values: answers are the same in every language", () => {
    const shapes = ["en", "pt-BR", "ar", "ja"].map((lang) => answerShape(localizeSurvey(survey, [lang]).survey));
    for (const shape of shapes) expect(shape).toEqual(answerShape(survey));
    // And the source survey itself is untouched.
    expect(survey.questions[0]!.prompt).toBe("How easy was it to check out today?");
  });

  it("shows the source, with its words, when nothing matches", () => {
    const shown = localizeSurvey(survey, ["ja-JP"]);
    expect(shown.survey).toBe(survey);
    expect(shown.language).toBe("en");
    expect(shown.labels.language).toBe("en");
  });

  it("gives the card's words in the source language when it's shown as written", () => {
    const spanish = parsedSurvey({ ...RAW_SURVEY, sourceLanguage: "es", translations: undefined });
    const shown = localizeSurvey(spanish, ["en-US"]);
    expect(shown.language).toBe("es");
    expect(shown.labels.text("submit")).toBe("Enviar");
  });

  it("stays left to right on an Arabic device when the survey has no Arabic", () => {
    const englishOnly = parsedSurvey({ ...RAW_SURVEY, translations: undefined });
    const shown = localizeSurvey(englishOnly, ["ar-SA"]);
    expect(shown.language).toBe("en");
    expect(shown.labels.rtl).toBe(false);
  });

  it("forces no direction for a survey with no languages set, so it shows as before", () => {
    const { sourceLanguage: _s, translations: _t, ...old } = RAW_SURVEY;
    for (const device of [["ar-SA"], ["he"], ["en-US"], []]) {
      const shown = localizeSurvey(parsedSurvey(old), device);
      expect(shown.language).toBeNull();
      expect(shown.labels.dir).toBeNull();
      expect(shown.labels.rtl).toBe(false);
      expect(shown.labels.language).toBe("en");
    }
    // A card given no labels doesn't force one either.
    expect(ENGLISH_LABELS.dir).toBeNull();
    expect(surveyLabels(undefined).dir).toBeNull();
    expect(surveyLabels("not a tag").dir).toBeNull();
  });

  it("forces the shown language's direction when it's known", () => {
    expect(surveyLabels("ar").dir).toBe("rtl");
    expect(surveyLabels("he-IL").dir).toBe("rtl");
    expect(surveyLabels("en").dir).toBe("ltr");
    // Known but not shipped: English words, left to right.
    expect(surveyLabels("sw").dir).toBe("ltr");
    expect(localizeSurvey(parsedSurvey(), ["ar-SA"]).labels.dir).toBe("rtl");
    expect(localizeSurvey(parsedSurvey({ ...RAW_SURVEY, translations: undefined }), ["ar-SA"]).labels.dir).toBe("ltr");
  });

  it("lays out right to left for Arabic and Hebrew", () => {
    expect(surveyLabels("ar").rtl).toBe(true);
    expect(surveyLabels("iw-IL").rtl).toBe(true);
    expect(surveyLabels("en").rtl).toBe(false);
  });
});

describe("built-in words", () => {
  it("fills placeholders", () => {
    expect(surveyLabels("en").text("progress", { current: 1, total: 3 })).toBe("1 of 3");
    expect(surveyLabels("pt-BR").text("progress", { current: 2, total: 3 })).toBe("2 de 3");
    expect(surveyLabels("en").text("rating", { n: 4, max: 5 })).toBe("Rating 4 of 5");
    expect(surveyLabels(null).text("close")).toBe("Close survey");
  });

  it("uses the localized thanks as the default thank-you, timed by its length", () => {
    const thanks = surveyLabels("pt-BR").text("thanks");
    expect(thanksMessage(null, thanks)).toBe("Obrigado!");
    expect(thanksMessage("  Valeu  ", thanks)).toBe("Valeu");
    expect(thanksMessage(null)).toBe("Thanks!");
    expect(thanksDurationMs(null, null, thanks)).toBe(Math.max(1300, 1000 + 50 * [...thanks].length));
  });
});

// ── Reported back: impressions, responses, setLocale ──────────────────────────

type Sent = { path: string; body: Record<string, Record<string, unknown>[]> };

describe("language in the device context", () => {
  let sent: Sent[];

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { body: string }) => {
        const path = new URL(url).pathname;
        if (path === "/api/sdk/config") return { ok: false, status: 304, headers: { get: () => null }, text: async () => "" };
        sent.push({ path, body: JSON.parse(init.body) });
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => "" };
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function newClient() {
    return createClient({
      apiKey: "ms_test_x",
      storage: memoryStorage(),
      platform: "android",
      refreshOnForeground: false,
      subscribeForeground: () => () => {},
    });
  }

  const completed: SurveyResult = { answers: [{ questionId: "q2", value: { choice: "gift" } }], completed: true, dismissed: false };
  const contexts = (path: string) => sent.filter((s) => s.path === path).map((s) => (s.body.impressions ?? s.body.responses)![0]!.context as Record<string, unknown>);

  it("reports the shown language on both the impression and the response", async () => {
    const client = newClient();
    client.setLocale("pt-BR");
    const active = client.presentInline(parsedSurvey());
    expect(active.preferredLanguages).toEqual(["pt-BR"]);
    active.shown();
    active.close(completed);
    await vi.advanceTimersByTimeAsync(0);

    const [impression] = contexts("/api/sdk/impressions");
    const [response] = contexts("/api/sdk/responses");
    expect(impression).toMatchObject({ platform: "android", locale: "pt-BR", appLanguage: "pt-BR", surveyLanguage: "pt-BR" });
    expect(response).toEqual(impression);
  });

  it("reports the source language when no translation matches, and omits it when unknown", async () => {
    const client = newClient();
    client.setLocale("ja");
    client.presentInline(parsedSurvey()).close(completed);
    const { sourceLanguage: _s, translations: _t, ...old } = RAW_SURVEY;
    client.presentInline(parsedSurvey(old)).close(completed);
    await vi.advanceTimersByTimeAsync(0);

    const [first, second] = contexts("/api/sdk/impressions");
    expect(first?.surveyLanguage).toBe("en");
    expect(second).not.toHaveProperty("surveyLanguage");
    expect(contexts("/api/sdk/responses")[1]).not.toHaveProperty("surveyLanguage");
  });

  it("reports the setLocale value as appLanguage in one spelling, and leaves out one that isn't a language", async () => {
    const client = newClient();
    client.setLocale("pt_br");
    client.presentInline(parsedSurvey()).close(completed);
    client.setLocale("not a tag");
    client.presentInline(parsedSurvey()).close(completed);
    await vi.advanceTimersByTimeAsync(0);
    const [first, second] = contexts("/api/sdk/impressions");
    expect(first).toMatchObject({ appLanguage: "pt-BR", locale: "pt_br" });
    expect(second).not.toHaveProperty("appLanguage");
  });

  it("setLocale(null) or blank goes back to the device's languages", async () => {
    // The device's language, as the JS runtime reports it.
    vi.stubGlobal("Intl", { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale: "de-DE" }) }) });
    const client = newClient();
    expect(client.preferredLanguages()).toEqual(["de-DE"]);
    client.setLocale("ar");
    expect(client.preferredLanguages()).toEqual(["ar"]);
    client.setLocale("   ");
    expect(client.preferredLanguages()).toEqual(["de-DE"]);
    client.setLocale("ar");
    client.setLocale(null);
    expect(client.preferredLanguages()).toEqual(["de-DE"]);

    client.presentInline(parsedSurvey()).close(completed);
    await vi.advanceTimersByTimeAsync(0);
    // Without setLocale the app's own language is unknown on React Native: left out.
    const [context] = contexts("/api/sdk/impressions");
    expect(context).not.toHaveProperty("appLanguage");
    expect(context).toMatchObject({ locale: "de-DE", surveyLanguage: "en" });
  });
});

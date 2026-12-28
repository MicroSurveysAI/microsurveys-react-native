// Generated file: do not edit by hand.
// Picks which language a survey is shown in. Every SDK and the console implement these same rules
// and test them against the same cases, so a user sees the language the console promised.
//
// Rules, in order, for each of the user's languages (most preferred first):
//   1. an exact match (after normalizing: "pt_BR" is "pt-BR", "iw" is "he"),
//   2. else any of the survey's languages with the same base language. A plain one ("pt") beats a
//      regional one; among regional ones the survey's order decides. Chinese compares by script
//      (Simplified or Traditional), inferred from the region when missing.
// Nothing matches → null, and the caller shows the survey's own (source) language.

const LEGACY: Record<string, string> = { iw: "he", in: "id", ji: "yi", no: "nb", tl: "fil" };
const TRADITIONAL_REGIONS = new Set(["TW", "HK", "MO"]);

type Parsed = { lang: string; script: string | null; region: string | null };

function parse(tag: string | null | undefined): Parsed | null {
  if (typeof tag !== "string") return null;
  // POSIX locales carry an encoding or modifier: "en_US.UTF-8", "de_DE@euro".
  const parts = tag.trim().split(/[.@]/)[0]!.replace(/_/g, "-").split("-").filter(Boolean);
  const first = parts[0]?.toLowerCase() ?? "";
  if (!/^[a-z]{2,3}$/.test(first)) return null;
  const lang = LEGACY[first] ?? first;
  let script: string | null = null;
  let region: string | null = null;
  for (const p of parts.slice(1)) {
    if (p.length === 1) break; // an extension ("-u-co-phonebk") starts: the rest isn't language
    if (!script && !region && /^[a-zA-Z]{4}$/.test(p)) script = p[0]!.toUpperCase() + p.slice(1).toLowerCase();
    else if (!region && (/^[a-zA-Z]{2}$/.test(p) || /^[0-9]{3}$/.test(p))) region = p.toUpperCase();
  }
  // Only Chinese is told apart by script; elsewhere the script is dropped ("sr-Latn" is "sr").
  if (lang === "zh") script ??= region && TRADITIONAL_REGIONS.has(region) ? "Hant" : "Hans";
  else script = null;
  return { lang, script, region };
}

/** A BCP 47 tag in one spelling ("pt_BR" → "pt-BR", "zh-TW" → "zh-Hant-TW"), or null if it isn't one. */
export function normalizeLanguage(tag: string | null | undefined): string | null {
  const p = parse(tag);
  return p ? [p.lang, p.script, p.region].filter(Boolean).join("-") : null;
}

function base(p: Parsed): string {
  return p.script ? `${p.lang}-${p.script}` : p.lang;
}

/** The first of `available` that suits the user's `preferred` languages, as written in `available`. */
export function matchLanguage(preferred: readonly (string | null | undefined)[], available: readonly string[]): string | null {
  const candidates = available.flatMap((tag) => {
    const p = parse(tag);
    return p ? [{ tag, p, full: normalizeLanguage(tag)! }] : [];
  });
  for (const pref of preferred) {
    const want = parse(pref);
    if (!want) continue;
    const full = normalizeLanguage(pref);
    const exact = candidates.find((c) => c.full === full);
    if (exact) return exact.tag;
    const same = candidates.filter((c) => base(c.p) === base(want));
    const plain = same.find((c) => !c.p.region);
    if (plain) return plain.tag;
    if (same[0]) return same[0].tag;
  }
  return null;
}

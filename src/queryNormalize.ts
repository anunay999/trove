/**
 * Query-side normalization for retrieval.
 *
 * Natural-language questions failed both retrieval arms (bench finding, LongMemEval
 * pilot): "How many weddings have I attended in this year?" matched nothing,
 * because websearch_to_tsquery ANDs every term and question scaffolding dilutes
 * the query embedding. Normalization strips interrogatives, stop words, pronouns,
 * and auxiliaries so the query arrives at tsquery/embedding as its content terms:
 * "weddings attended year".
 *
 * Applied to search/recall queries only. grep stays exact-string by design, and
 * slug/title ilike matching keeps the original query. When nothing survives
 * (e.g. a stop-word-only query) the original text is returned so the caller's
 * empty-tsquery guard keeps behaving as before (F6/R7).
 */

// NOTE: this is NOT a superset of Postgres's english dictionary — pg also
// strips `after, because, all, each, before, during, while, until, just, some,
// most, any, both` and more, none of which are listed here. On the pg path that
// is harmless (to_tsvector filters again downstream), but the in-memory driver
// uses these terms as raw substring probes, so a missing entry like "all"
// becomes a live probe matching "call"/"small". Keep that asymmetry in mind
// before treating this list as authoritative for both drivers.
const QUESTION_STOP_WORDS = new Set([
  // English stop words (negators "no"/"not"/"nor" deliberately kept OUT —
  // stripping them flips meaning)
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from",
  "if", "in", "into", "of", "off", "on", "or", "out",
  "over", "so", "such", "than", "that", "the", "their", "then", "there",
  "these", "this", "those", "through", "to", "too", "under", "up", "very",
  // pronouns / determiners
  "i", "me", "my", "mine", "we", "us", "our", "ours", "you", "your", "yours",
  "he", "him", "his", "she", "her", "hers", "it", "its", "they", "them",
  "theirs", "anyone", "someone", "everyone", "anything", "something",
  // auxiliaries / modals / copula
  "am", "is", "was", "were", "been", "being", "do", "does", "did", "doing",
  "have", "has", "had", "having", "can", "could", "will", "would", "shall",
  "should", "may", "might", "must",
  // interrogatives and question scaffolding
  "who", "whom", "whose", "what", "which", "when", "where", "why", "how",
  // meta words that index no content
  "many", "much", "count", "number", "amount", "list", "tell", "show",
  "give", "know", "think", "remember", "currently", "now", "today", "ago",
  "please", "thanks", "yes", "yeah",
  // pg's english dictionary also strips these; without them the in-memory
  // driver's gate diverges from the pg empty-tsquery guard ("all" became a
  // live probe matching "call" — backlog #6/#24). On the pg path these are
  // stripped again downstream, so listing them here changes nothing there.
  "all", "any", "both", "each", "some", "most", "just", "after", "before",
  "because", "during", "while", "until",
]);

/**
 * Reduce a query to its content terms (lowercased, deduped, stop words and
 * single-letter fragments removed; numerals kept). Returns the trimmed original
 * query when no term survives.
 */
/**
 * Content terms with NO fallback: an all-stop-word input yields `[]`.
 *
 * This is the honest "does this text carry lexical signal?" question. Callers
 * that must not silently resurrect a stop-word-only query — the empty-tsquery
 * gate (F6/R7) and document-side token extraction — use this, not
 * `retrievalQueryTerms`, which deliberately falls back to the original text.
 */
export function contentTerms(text: string): string[] {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return [
    ...new Set(
      tokens.filter((token) => token.length > 1 && (/^\d+$/.test(token) || !QUESTION_STOP_WORDS.has(token))),
    ),
  ];
}

export function normalizeRetrievalQuery(query: string): string {
  const normalized = contentTerms(query).join(" ").trim();
  return normalized.length >= 2 ? normalized : query.trim();
}

/** Content terms of the normalized query, for token-level scoring. */
export function retrievalQueryTerms(query: string): string[] {
  const normalized = normalizeRetrievalQuery(query);
  return normalized.split(/\s+/).filter((term) => term.length > 0);
}

/**
 * Light English singularization for token matching — deliberately NOT a
 * stemmer. It exists so the in-memory store's lexical arm approximates what
 * pg's english-dictionary `to_tsvector` does for the two divergences that
 * actually bit us (backlog #6): plural query terms missing singular stored
 * text ("weddings" vs "wedding"), and raw substring probes hitting inside
 * words ("all" matching "call"). Anything beyond plural/`ies` morphology is
 * out of scope here; residual asymmetry with pg is declared in store.ts's
 * module doc.
 */
export function normalizeMatchToken(token: string): string {
  if (token.length > 3 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && /[^aeiou]es$/.test(token) && /(s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.length > 2 && token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us")) return token.slice(0, -1);
  return token;
}

/** Lowercased alphanumeric tokens of a text, singularized — the match vocabulary. */
export function tokenizeForMatch(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(tokens.map(normalizeMatchToken));
}

/** Below this a title is too likely to occur by accident ("api", "db"). */
export const MIN_NAMED_TITLE_CHARS = 4;
/** Longest title, in words, a question can name. */
const MAX_NAMED_TITLE_WORDS = 10;
/** Bound on phrases per query, so a pasted paragraph cannot fan out the index probe. */
const MAX_NAMED_TITLE_PHRASES = 400;

/**
 * Every phrase a question could be naming a note by: its word n-grams, up to
 * ten words, lowercased, once with each word as typed and once with edge
 * punctuation stripped ("watchman?" -> "watchman"). A note whose title equals
 * one of these, ignoring case, is named by the question. Postgres matches them
 * with `title ILIKE ANY(...)`, which the title trigram index serves (measured
 * on 20k rows with seq scans off: bitmap index scan, 0.09 ms; the
 * word-similarity operators scan every row, 118 ms).
 */
export function namedTitlePhrases(query: string): string[] {
  const raw = query.toLowerCase().split(/\s+/).filter(Boolean);
  const stripped = raw.map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
  const phrases = new Set<string>();
  for (const words of [raw, stripped]) {
    for (let length = 1; length <= MAX_NAMED_TITLE_WORDS; length += 1) {
      for (let start = 0; start + length <= words.length; start += 1) {
        const phrase = words.slice(start, start + length).join(" ");
        if (phrase.length >= MIN_NAMED_TITLE_CHARS && /[\p{L}\p{N}]/u.test(phrase)) phrases.add(phrase);
        if (phrases.size >= MAX_NAMED_TITLE_PHRASES) return [...phrases];
      }
    }
  }
  return [...phrases];
}

/** True when the question names this note by its exact title (see namedTitlePhrases). */
export function queryNamesTitle(phrases: ReadonlySet<string>, title: string): boolean {
  return phrases.has(title.toLowerCase().replace(/\s+/g, " ").trim());
}

/** namedTitlePhrases escaped for ILIKE, so a % or _ in the question stays literal. */
export function namedTitlePatterns(query: string): string[] {
  return namedTitlePhrases(query).map((phrase) => phrase.replace(/[\\%_]/g, "\\$&"));
}

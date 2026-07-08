const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "for", "with", "as", "by", "at", "from",
  "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those",
  "de", "la", "el", "los", "las", "un", "una", "y", "o", "en", "que", "del", "por", "con", "para",
]);

// Lowercase, strip diacritics, split on non-alphanumerics, drop stopwords and
// single characters. Shared by the keyword channels of both backends.
export function tokenize(text: string): string[] {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

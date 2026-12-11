// Text matching helpers shared by the engine and the data validator.

// Lower-cases, drops apostrophes, turns any other punctuation into spaces and
// collapses whitespace, so "What's your AGE?!" becomes "whats your age".
export function normalise(text) {
  return String(text)
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Number of single-character edits between two words (stops early past `max`).
export function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

// Compiles one keyword into a matcher.
//   "age"      whole word only            "invent*"  any word starting "invent"
//   "how old"  whole phrase
// `fuzzy` (single long words only) tolerates typos: "westinghous" -> "westinghouse".
export function compileKeyword(keyword) {
  const isPrefix = keyword.trim().endsWith("*");
  const base = normalise(isPrefix ? keyword.trim().slice(0, -1) : keyword);
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const canFuzzy = !isPrefix && base.length >= 6 && !base.includes(" ");
  const maxEdits = base.length >= 9 ? 2 : 1;
  return {
    keyword,
    length: base.length,
    regex: new RegExp(`(^| )${escaped}${isPrefix ? "[a-z0-9]*" : ""}( |$)`),
    fuzzy: canFuzzy
      ? (text) => text.split(" ").some((w) => w.length >= 4 && editDistance(w, base, maxEdits) <= maxEdits)
      : null
  };
}

type SearchEntry = { name: string; relativePath: string; type: string };

// Characters at the same index come from the same physical key (EN QWERTY <-> RU ЙЦУКЕН).
const englishKeys = "`qwertyuiop[]\\asdfghjkl;'zxcvbnm,./~!@#$%^&*()_+{}|:\"<>?";
const russianKeys = "ёйцукенгшщзхъ\\фывапролджэячсмитьбю.Ё!\"№;%:?*()_+ХЪ/ЖЭБЮ,";
const englishToRussian = new Map(Array.from(englishKeys, (key, index) => [key, russianKeys[index]]));
const russianToEnglish = new Map(Array.from(russianKeys, (key, index) => [key, englishKeys[index]]));
const layoutLetter = /[a-zа-яё]/iu;

function escapePattern(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
}

function layoutPattern(query: string, layout: ReadonlyMap<string, string>): string {
  return Array.from(query, (character) => {
    const literal = escapePattern(character);
    const converted = layout.get(character.toLowerCase());
    if (converted === undefined || converted === character) return literal;
    const alternative = escapePattern(converted);
    return layoutLetter.test(character) ? alternative : `(?:${literal}|${alternative})`;
  }).join("");
}

/** Build a case-insensitive regex matching the query as typed or on the opposite EN/RU layout. */
export function fileNamePattern(text: string): RegExp | null {
  const query = text.trim();
  if (!query) return null;
  const patterns = new Set([escapePattern(query)]);
  if (layoutLetter.test(query)) {
    patterns.add(layoutPattern(query, englishToRussian));
    patterns.add(layoutPattern(query, russianToEnglish));
  }
  return new RegExp([...patterns].join("|"), "giu");
}

function layoutMatchStrings(text: string): string[] {
  const query = text.trim().toLowerCase();
  if (!query) return [];
  const results = [query];
  if (layoutLetter.test(query)) {
    const convert = (layout: ReadonlyMap<string, string>) =>
      Array.from(query, (ch) => layout.get(ch) ?? ch).join("");
    for (const variant of [convert(englishToRussian), convert(russianToEnglish)]) {
      if (variant !== query && !results.includes(variant)) results.push(variant);
    }
  }
  return results;
}

export function treeMatches<T extends SearchEntry>(tree: Record<string, T[]>, text: string): T[] {
  const pattern = fileNamePattern(text);
  if (!pattern) return [];
  const variants = layoutMatchStrings(text);
  const matches: T[] = [];
  const visited = new Set<string>();
  const visit = (folder: string) => {
    if (visited.has(folder)) return;
    visited.add(folder);
    for (const entry of tree[folder] ?? []) {
      pattern.lastIndex = 0;
      if (pattern.test(entry.name)) matches.push(entry);
      if (entry.type === "directory") visit(entry.relativePath.replace(/^\.\//, ""));
    }
  };
  visit("");
  const rank = (entry: T) => {
    const name = entry.name.toLowerCase();
    if (variants.some((v) => name === v)) return 0;
    if (variants.some((v) => name.startsWith(v))) return 1;
    return 2;
  };
  return matches.sort((a, b) => rank(a) - rank(b));
}

export function listMatches<T extends SearchEntry>(rows: readonly T[], text: string): T[] {
  const pattern = fileNamePattern(text);
  if (!pattern) return [];
  return rows.filter((row) => {
    pattern.lastIndex = 0;
    return pattern.test(row.name);
  });
}

export function ancestorFolders(relativePath: string): string[] {
  const parts = relativePath.replace(/^\.\//, "").split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

export function highlightedParts(name: string, text: string): Array<{ text: string; match: boolean }> {
  const pattern = fileNamePattern(text);
  if (!pattern) return [{ text: name, match: false }];
  const matches = [...name.matchAll(pattern)];
  if (!matches.length) return [{ text: name, match: false }];
  const result: Array<{ text: string; match: boolean }> = [];
  let start = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    if (index > start) result.push({ text: name.slice(start, index), match: false });
    result.push({ text: match[0], match: true });
    start = index + match[0].length;
  }
  if (start < name.length) result.push({ text: name.slice(start), match: false });
  return result;
}

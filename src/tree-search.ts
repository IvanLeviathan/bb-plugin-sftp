type SearchEntry = { name: string; relativePath: string; type: string };

export function treeMatches<T extends SearchEntry>(tree: Record<string, T[]>, text: string): T[] {
  const query = text.trim().toLowerCase();
  if (!query) return [];
  const matches: T[] = [];
  const visited = new Set<string>();
  const visit = (folder: string) => {
    if (visited.has(folder)) return;
    visited.add(folder);
    for (const entry of tree[folder] ?? []) {
      if (entry.name.toLowerCase().includes(query)) matches.push(entry);
      if (entry.type === "directory") visit(entry.relativePath.replace(/^\.\//, ""));
    }
  };
  visit("");
  const rank = (entry: T) => entry.name.toLowerCase() === query ? 0 : entry.name.toLowerCase().startsWith(query) ? 1 : 2;
  return matches.sort((a, b) => rank(a) - rank(b));
}

export function ancestorFolders(relativePath: string): string[] {
  const parts = relativePath.replace(/^\.\//, "").split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

export function highlightedParts(name: string, text: string): Array<{ text: string; match: boolean }> {
  const query = text.trim().toLowerCase();
  if (!query) return [{ text: name, match: false }];
  const result: Array<{ text: string; match: boolean }> = [];
  const normalized = name.toLowerCase();
  let start = 0;
  let index: number;
  while ((index = normalized.indexOf(query, start)) >= 0) {
    if (index > start) result.push({ text: name.slice(start, index), match: false });
    result.push({ text: name.slice(index, index + query.length), match: true });
    start = index + query.length;
  }
  if (start < name.length) result.push({ text: name.slice(start), match: false });
  return result;
}

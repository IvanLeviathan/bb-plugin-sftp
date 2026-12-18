export type DiffLine = {
  kind: "same" | "added" | "removed";
  text: string;
  localLine?: number;
  remoteLine?: number;
};

export type DiffResult = {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
};

const MAX_LCS_CELLS = 400_000;

/**
 * Compute a line-by-line diff between local (left) and remote (right) text.
 * Uses LCS for typical files and falls back to a trimmed prefix/suffix diff
 * when the matrix would exceed MAX_LCS_CELLS to keep the UI responsive.
 */
export function computeLineDiff(localText: string, remoteText: string): DiffResult {
  const left = localText.replace(/\r\n/g, "\n").split("\n");
  const right = remoteText.replace(/\r\n/g, "\n").split("\n");

  // Trim matching prefix and suffix first (fast path for identical or small edits).
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  for (let i = 0; i < prefix; i++) {
    lines.push({ kind: "same", text: left[i]!, localLine: i + 1, remoteLine: i + 1 });
  }

  if (midLeft.length > 0 && midRight.length > 0 && midLeft.length * midRight.length <= MAX_LCS_CELLS) {
    const m = midLeft.length;
    const n = midRight.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midLeft[i] === midRight[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const across = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= across ? down : across;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midLeft[i] === midRight[j]) {
        lines.push({ kind: "same", text: midLeft[i]!, localLine: prefix + i + 1, remoteLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        lines.push({ kind: "removed", text: midLeft[i]!, localLine: prefix + i + 1 });
        removed++;
        i++;
      } else {
        lines.push({ kind: "added", text: midRight[j]!, remoteLine: prefix + j + 1 });
        added++;
        j++;
      }
    }
    while (i < m) {
      lines.push({ kind: "removed", text: midLeft[i]!, localLine: prefix + i + 1 });
      removed++;
      i++;
    }
    while (j < n) {
      lines.push({ kind: "added", text: midRight[j]!, remoteLine: prefix + j + 1 });
      added++;
      j++;
    }
  } else {
    if (midLeft.length * midRight.length > MAX_LCS_CELLS) truncated = true;
    for (let i = 0; i < midLeft.length; i++) {
      lines.push({ kind: "removed", text: midLeft[i]!, localLine: prefix + i + 1 });
      removed++;
    }
    for (let j = 0; j < midRight.length; j++) {
      lines.push({ kind: "added", text: midRight[j]!, remoteLine: prefix + j + 1 });
      added++;
    }
  }

  for (let i = 0; i < suffix; i++) {
    const lIdx = left.length - suffix + i;
    const rIdx = right.length - suffix + i;
    lines.push({ kind: "same", text: left[lIdx]!, localLine: lIdx + 1, remoteLine: rIdx + 1 });
  }

  return { lines, added, removed, truncated };
}

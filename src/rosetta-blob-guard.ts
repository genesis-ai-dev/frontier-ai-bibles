export function isValidRosettaBlobKey(key: string): boolean {
  if (!key || key.includes("..") || key.includes("//")) return false;
  return /^rosetta\/[a-zA-Z0-9_./-]+\.(json|jsonl|md|txt|log|tsv|csv|srt|usfm|xml|html)$/.test(
    key,
  );
}

export function isBlockedLeakageKey(key: string): boolean {
  if (!key) return false;
  return /(^|\/)splits\/(test|dev)\.jsonl$/i.test(key) || /(^|\/)test\.jsonl$/i.test(key);
}

export function isReferenceVaultKey(key: string): boolean {
  return key.startsWith("rosetta/reference/");
}

export function contentTypeForKey(key: string): string {
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".jsonl")) return "application/x-ndjson; charset=utf-8";
  if (key.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (key.endsWith(".tsv")) return "text/tab-separated-values; charset=utf-8";
  if (key.endsWith(".csv")) return "text/csv; charset=utf-8";
  if (key.endsWith(".srt")) return "text/plain; charset=utf-8";
  if (key.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (key.endsWith(".html")) return "text/html; charset=utf-8";
  if (key.endsWith(".mp4")) return "video/mp4";
  if (key.endsWith(".webm")) return "video/webm";
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".jpg")) return "image/jpeg";
  return "text/plain; charset=utf-8";
}

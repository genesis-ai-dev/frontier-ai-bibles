/** Pure checks for public compute missions and packs. */

const BLOCKED_SOURCE_TIERS = new Set(["RESTRICTED", "SENSITIVE"]);

export function sourcesInventoryBlocksPublic(packSummary: unknown): boolean {
  if (!packSummary || typeof packSummary !== "object") return false;
  const inventory = (packSummary as Record<string, unknown>).sources_inventory;
  if (!inventory || typeof inventory !== "object") return false;
  const tier = String((inventory as Record<string, unknown>).opsec_tier || "")
    .trim()
    .toUpperCase();
  return BLOCKED_SOURCE_TIERS.has(tier);
}

export function packIso3FromBlobKey(key: string): string | null {
  const match = key.match(/^rosetta\/packs\/([a-z]{3})\//i);
  return match ? match[1].toLowerCase() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function verseHasExistingDraft(verse: unknown): boolean {
  const record = asRecord(verse);
  if (!record) return false;
  return String(record.existing_draft || "").trim().length > 0;
}

/**
 * A mission that names a chunk may be issued only when that chunk is present
 * and usable. Repair chunks must include at least one existing draft verse.
 * Starter chunks may carry source verses without an existing draft.
 */
export function chunkPayloadIsIssuable(
  chunk: unknown,
  payload: Record<string, unknown> | null,
): boolean {
  const record = asRecord(chunk);
  if (!record) return false;
  const verses = record.verses;
  if (!Array.isArray(verses) || verses.length === 0) return false;

  const repairMode =
    typeof payload?.repair_mode === "string" && payload.repair_mode.trim().length > 0;
  const looksLikeRepair =
    repairMode || verses.some((verse) => asRecord(verse) && "existing_draft" in (verse as object));
  if (!looksLikeRepair) return true;
  return verses.some((verse) => verseHasExistingDraft(verse));
}

export function draftSubmissionIssue(kind: string, iso3: string, data: unknown): string | null {
  const normalized = kind.trim().toLowerCase();
  if (normalized !== "draft_chunk" && normalized !== "orchestrated_predict") return null;
  const record = asRecord(data);
  const verses = record?.verses;
  if (!Array.isArray(verses) || verses.length === 0) return "draft_missing_verses";

  let valid = 0;
  for (const item of verses) {
    const verse = asRecord(item);
    if (!verse) return "empty_verse";
    const vref = String(verse.vref || "").trim();
    const text = String(verse.draft || verse.target || verse[iso3] || "").trim();
    if (!vref || text.length < 4) return "empty_verse";
    valid += 1;
  }
  return valid > 0 ? null : "draft_no_valid_verses";
}

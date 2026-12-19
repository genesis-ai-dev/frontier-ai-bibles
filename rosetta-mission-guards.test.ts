import assert from "node:assert/strict";
import test from "node:test";
import {
  chunkPayloadIsIssuable,
  draftSubmissionIssue,
  packIso3FromBlobKey,
  sourcesInventoryBlocksPublic,
} from "./src/rosetta-mission-guards.ts";

test("restricted or sensitive source inventories stay off the public compute path", () => {
  assert.equal(
    sourcesInventoryBlocksPublic({ sources_inventory: { opsec_tier: "RESTRICTED" } }),
    true,
  );
  assert.equal(
    sourcesInventoryBlocksPublic({ sources_inventory: { opsec_tier: "sensitive" } }),
    true,
  );
  assert.equal(sourcesInventoryBlocksPublic({ sources_inventory: { opsec_tier: "OPEN" } }), false);
  assert.equal(sourcesInventoryBlocksPublic({ sources_inventory: { sources: [] } }), false);
  assert.equal(sourcesInventoryBlocksPublic(null), false);
});

test("pack blob keys expose the language code", () => {
  assert.equal(packIso3FromBlobKey("rosetta/packs/bsh/chunks/2CO_10.json"), "bsh");
  assert.equal(packIso3FromBlobKey("rosetta/contributions/fuv/ctb.json"), null);
});

test("repair chunks need an existing draft, starter chunks need source verses", () => {
  const starter = { verses: [{ vref: "JON 1:1", bsb_english: "Now the word of Yahweh came" }] };
  assert.equal(chunkPayloadIsIssuable(starter, { chunk_key: "rosetta/packs/mai/chunks/JON_1.json" }), true);
  assert.equal(chunkPayloadIsIssuable(null, { repair_mode: "red_chapter_replacement" }), false);
  assert.equal(
    chunkPayloadIsIssuable(
      { verses: [{ vref: "1CH 3:1", existing_draft: "" }] },
      { repair_mode: "red_chapter_replacement" },
    ),
    false,
  );
  assert.equal(
    chunkPayloadIsIssuable(
      { verses: [{ vref: "1CH 2:1", existing_draft: "Ɓiɓɓe Isra'iila" }] },
      { repair_mode: "red_chapter_replacement" },
    ),
    true,
  );
});

test("draft submissions must include verse text", () => {
  assert.equal(draftSubmissionIssue("harvest_hunt", "gju", { resources: [] }), null);
  assert.equal(draftSubmissionIssue("draft_chunk", "fuv", { verses: [] }), "draft_missing_verses");
  assert.equal(
    draftSubmissionIssue("draft_chunk", "mgh", { verses: [{ vref: "EZR 2:43", draft: "" }] }),
    "empty_verse",
  );
  assert.equal(
    draftSubmissionIssue("draft_chunk", "fuv", {
      verses: [{ vref: "1CH 2:1", draft: "Ɓiɓɓe Isra'iila ɗee nii woni" }],
    }),
    null,
  );
});

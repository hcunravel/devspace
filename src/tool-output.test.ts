import assert from "node:assert/strict";
import {
  DEFAULT_INLINE_OUTPUT_CHARACTERS,
  createOutputPreview,
  outputMetadata,
  outputReceiptText,
} from "./tool-output.js";

assert.equal(DEFAULT_INLINE_OUTPUT_CHARACTERS, 12_000);

const complete = createOutputPreview("alpha\nbeta\n", 100);
assert.equal(complete.text, "alpha\nbeta\n");
assert.equal(complete.originalLines, 2);
assert.equal(complete.truncated, false);
assert.match(outputReceiptText(complete), /Complete output is included/);

const large = "HEAD-" + "x".repeat(20_000) + "-TAIL";
const preview = createOutputPreview(large, 1_000);
assert.equal(preview.truncated, true);
assert.equal(preview.originalCharacters, 20_010);
assert.equal(preview.inlineCharacters, 1_000);
assert.equal(Array.from(preview.text).length, 1_000);
assert.ok(preview.text.startsWith("HEAD-"));
assert.ok(preview.text.endsWith("-TAIL"));
assert.match(preview.text, /DevSpace inline preview truncated/);
assert.match(outputReceiptText(preview, "Process exited with code 0."), /bounded head\/tail preview/);
assert.deepEqual(outputMetadata(preview), {
  outputCharacters: 20_010,
  outputLines: 1,
  inlineOutputCharacters: 1_000,
  inlineOutputTruncated: true,
  omittedOutputCharacters: preview.omittedCharacters,
});

const unicode = createOutputPreview("🙂".repeat(50), 20);
assert.equal(unicode.originalCharacters, 50);
assert.equal(Array.from(unicode.text).length, 20);
assert.equal(unicode.truncated, true);

assert.throws(
  () => createOutputPreview("output", 0),
  /Inline output limit must be a positive integer/,
);

import assert from "node:assert/strict";
import test from "node:test";
import { buildChapterPackageEntries } from "./ebook-formats";

test("chapter packaging includes every chapter independently from outline entries", () => {
  const { manifest, spine } = buildChapterPackageEntries([
    { file: "text/chapter-0001.xhtml" },
    { file: "text/chapter-0002.xhtml" },
    { file: "text/chapter-0003.xhtml" },
  ]);
  assert.equal((manifest.match(/media-type="application\/xhtml\+xml"/g) ?? []).length, 3);
  assert.ok(manifest.includes('href="text/chapter-0003.xhtml"'));
  assert.equal((spine.match(/<itemref /g) ?? []).length, 3);
  assert.ok(spine.includes('idref="chapter-3"'));
});

import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import { verifyModelBytes, type ModelFileInfo } from "./models";

const bytes = new TextEncoder().encode("layout model chunk");

async function sha256Hex(value: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await webcrypto.subtle.digest("SHA-256", value);
  return Buffer.from(digest).toString("hex");
}

async function expectedFile(): Promise<ModelFileInfo> {
  return {
    file: "layout/model.part01.bin",
    bytes: bytes.byteLength,
    sha256: await sha256Hex(bytes),
    license: "Apache-2.0",
  };
}

test("verifyModelBytes accepts matching size and SHA-256 without document", async () => {
  await assert.doesNotReject(verifyModelBytes(bytes, await expectedFile()));
});

test("verifyModelBytes rejects an incorrect size", async () => {
  const expected = { ...await expectedFile(), bytes: bytes.byteLength + 1 };
  await assert.rejects(verifyModelBytes(bytes, expected), /模型文件大小不符/);
});

test("verifyModelBytes rejects an incorrect SHA-256", async () => {
  const expected = {
    ...await expectedFile(),
    sha256: await sha256Hex(new TextEncoder().encode("different model chunk")),
  };
  await assert.rejects(verifyModelBytes(bytes, expected), /模型文件校验失败/);
});

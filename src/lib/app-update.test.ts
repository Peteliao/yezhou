import assert from "node:assert/strict";
import test from "node:test";
import { isNewerVersion, parseDeployedVersion } from "./app-update";

test("app version comparison handles multi-digit semantic versions", () => {
  assert.equal(isNewerVersion("2.0.10", "2.0.9"), true);
  assert.equal(isNewerVersion("2.1.0", "2.0.99"), true);
  assert.equal(isNewerVersion("3.0.0", "2.9.9"), true);
  assert.equal(isNewerVersion("2.0.3", "2.0.3"), false);
  assert.equal(isNewerVersion("2.0.2", "2.0.3"), false);
  assert.equal(isNewerVersion("invalid", "2.0.3"), false);
});

test("deployed version payload rejects missing and malformed versions", () => {
  assert.equal(parseDeployedVersion({ version: "2.0.4" }), "2.0.4");
  assert.equal(parseDeployedVersion({}), null);
  assert.equal(parseDeployedVersion({ version: 204 }), null);
  assert.equal(parseDeployedVersion({ version: "2.0" }), null);
  assert.equal(parseDeployedVersion(null), null);
});

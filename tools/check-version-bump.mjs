import { execFileSync } from "node:child_process";

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function readVersion(revision) {
  const manifest = JSON.parse(git("show", `${revision}:package.json`));
  if (typeof manifest.version !== "string" || !VERSION_PATTERN.test(manifest.version)) {
    throw new Error(`${revision} 的 package.json 版本号必须使用 x.y.z 格式。`);
  }
  return manifest.version;
}

function compareVersions(first, second) {
  const firstParts = VERSION_PATTERN.exec(first).slice(1).map(Number);
  const secondParts = VERSION_PATTERN.exec(second).slice(1).map(Number);
  for (let index = 0; index < firstParts.length; index += 1) {
    if (firstParts[index] !== secondParts[index]) return firstParts[index] - secondParts[index];
  }
  return 0;
}

const [baseRevision, endRevision = "HEAD"] = process.argv.slice(2);
const nullRevision = /^0{40,64}$/;
const revisions = baseRevision && !nullRevision.test(baseRevision)
  ? git("rev-list", "--reverse", `${baseRevision}..${endRevision}`).split("\n").filter(Boolean)
  : [endRevision];
let failures = 0;

for (const revision of revisions) {
  const commit = git("rev-parse", revision);
  const currentVersion = readVersion(commit);
  const parents = git("rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
  if (!parents.length) {
    console.log(`版本检查通过：${commit.slice(0, 7)} 初始版本 ${currentVersion}`);
    continue;
  }
  const previousVersion = readVersion(parents[0]);
  if (compareVersions(currentVersion, previousVersion) <= 0) {
    console.error(`版本检查失败：${commit.slice(0, 7)} 的版本号必须大于父提交的 ${previousVersion}，当前为 ${currentVersion}。每个提交都必须递增 package.json 版本号。`);
    failures += 1;
  } else {
    console.log(`版本检查通过：${commit.slice(0, 7)} ${previousVersion} -> ${currentVersion}`);
  }
}

if (failures) process.exit(1);

import { version } from "../../package.json";

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

function versionParts(value: string): number[] | null {
  const match = VERSION_PATTERN.exec(value);
  return match ? match.slice(1).map(Number) : null;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const candidateParts = versionParts(candidate);
  const currentParts = versionParts(current);
  if (!candidateParts || !currentParts) return false;
  for (let index = 0; index < candidateParts.length; index += 1) {
    if (candidateParts[index] !== currentParts[index]) return candidateParts[index] > currentParts[index];
  }
  return false;
}

export function parseDeployedVersion(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = (payload as Record<string, unknown>).version;
  return typeof candidate === "string" && VERSION_PATTERN.test(candidate) ? candidate : null;
}

export async function fetchDeployedVersion(signal?: AbortSignal): Promise<string | null> {
  const response = await fetch(new URL("version.json", document.baseURI), { cache: "no-store", signal });
  if (!response.ok) return null;
  return parseDeployedVersion(await response.json() as unknown);
}

export function deployedVersionIsNewer(candidate: string | null): boolean {
  return candidate !== null && isNewerVersion(candidate, version);
}

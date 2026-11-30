import { useEffect, useState } from "react";
import { deployedVersionIsNewer, fetchDeployedVersion } from "./lib/app-update";

const UPDATE_CHECK_INTERVAL_MS = 10_000;

export function useAppUpdate(): string | null {
  const [availableVersion, setAvailableVersion] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let checking = false;
    const check = async () => {
      if (checking || controller.signal.aborted) return;
      checking = true;
      try {
        const deployedVersion = await fetchDeployedVersion(controller.signal);
        if (!controller.signal.aborted && deployedVersionIsNewer(deployedVersion)) {
          setAvailableVersion(deployedVersion);
        }
      } catch {
        return;
      } finally {
        checking = false;
      }
    };
    const checkWhenVisible = () => {
      if (document.visibilityState === "visible") void check();
    };

    void check();
    const interval = window.setInterval(checkWhenVisible, UPDATE_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", checkWhenVisible);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", checkWhenVisible);
    };
  }, []);

  return availableVersion;
}

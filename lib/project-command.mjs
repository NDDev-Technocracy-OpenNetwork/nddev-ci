import { spawn } from "node:child_process";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";

export const runnerFailureReasons = new Set([
  "docker-timeout", "docker-unavailable", "cache-unavailable",
  "network-unavailable", "runner-storage",
  "disk-quota-exceeded", "bun-cache-eacces", "cargo-advisory-ownership",
]);

export const upstreamFailureReasons = new Set([
  "github-5xx", "github-transport", "ghcr-5xx", "ghcr-transport", "upstream-unavailable",
]);

export const failureReasonPattern = /^[a-z0-9-]{1,64}$/;

// Project output is not evidence of the failure's owning layer.
export function runProjectCommand(command, args, {cwd, environment = process.env} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env: environment, stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  runProjectCommand(command, args).then((code) => { process.exitCode = code; }).catch(() => {
    console.error("::error::The project command could not complete.");
    process.exitCode = 1;
  });
}

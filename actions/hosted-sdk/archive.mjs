import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ActionError } from "../../lib/release-asset.mjs";

const transientTransport = new Set(["EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET"]);

// A stalled connection to the official SDK source can fail before an HTTP response exists.
export async function fetchSdkResource(url, description, timeout) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      const raw = error?.cause?.code ?? error?.code;
      const code = typeof raw === "string" && /^[A-Z0-9_]+$/.test(raw) ? raw : "unavailable";
      if (!transientTransport.has(code) || attempt === 2)
        throw new ActionError(`The ${description} request failed (${code}).`);
      console.warn(`Transient ${description} transport failure (${code}); retrying the same source (${attempt + 1}/2).`);
      await delay(250 * 2 ** attempt);
    }
  }
}

export async function downloadArchive(url, destination, expected, sdk, { algorithm = "sha256", size = null } = {}) {
  const response = await fetchSdkResource(url, `${sdk} archive`, 1800000);
  if (!response.ok || !response.body)
    throw new ActionError(`The ${sdk} archive download failed: HTTP ${response.status}.`);
  const hash = createHash(algorithm);
  let totalBytes = 0;
  const output = openSync(destination, "wx", 0o600);
  try {
    for await (const chunk of response.body) {
      hash.update(chunk);
      totalBytes += chunk.length;
      if (size !== null && totalBytes > size)
        throw new ActionError(`The ${sdk} archive exceeds its published size.`);
      let written = 0;
      while (written < chunk.length) written += writeSync(output, chunk, written, chunk.length - written);
    }
  } finally {
    closeSync(output);
  }
  if (size !== null && totalBytes !== size)
    throw new ActionError(`The ${sdk} archive differs from its published size.`);
  if (hash.digest("hex") !== expected)
    throw new ActionError(`The ${sdk} archive differs from its published digest.`);
}

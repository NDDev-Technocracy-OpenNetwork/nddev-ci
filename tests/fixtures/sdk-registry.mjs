import { writeFileSync } from "node:fs";
import path from "node:path";

export function writeSdkRegistry(directory, entries = {}) {
  const technologies = Object.entries(entries).map(([name, definition]) => {
    const {kind, versions} = Array.isArray(definition)
      ? {kind: "toolchain", versions: definition} : definition;
    const lines = versions.map((version, index) =>
      `{ version = ${JSON.stringify(version)}, role = "${index ? "compat" : "latest"}" }`);
    return `[technologies.${JSON.stringify(name)}]\nkind = "${kind}"\nlines = [${lines.join(", ")}]\n`;
  });
  const file = path.join(directory, "registry.json");
  writeFileSync(file, JSON.stringify({
    schema_version: 1, registry_commit: "a".repeat(40), technologies_toml: technologies.join("\n") || "[technologies]\n",
  }));
  return file;
}

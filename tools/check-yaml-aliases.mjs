// Rejects YAML anchors and aliases in workflows, actions and examples. A small lexer of YAML's
// token structure reads each file without a YAML library and without loading its values: `&` and
// `*` count only where a node starts, never inside a quoted, plain or block scalar or a comment.
// It also reports the lexical errors it meets; actionlint and zizmor parse the full grammar.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

const selected = /(?:^|\/)\.github\/(?:workflows|actions)\/.+\.ya?ml$|(?:^|\/)action\.ya?ml$|^examples\/.+\.ya?ml$/;
const space = /\s/;
const flowIndicator = /[,[\]{}]/;

// The index after the closing quote of a scalar opened before `from`, or -1 if the line ends first.
function closeQuote(line, from, quote) {
  for (let index = from; index < line.length; index++) {
    if (quote === '"' && line[index] === "\\") index++;
    else if (line[index] === quote) {
      if (quote === "'" && line[index + 1] === "'") index++;
      else return index + 1;
    }
  }
  return -1;
}

/** Every anchor, alias and lexical error of one YAML text, as `{line, column, message}`. */
export function scan(text) {
  const found = [];
  const report = (line, column, message) => found.push({ line, column, message });
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const flow = [];
  let quote = null;
  let block = null;
  let plain = null;
  let mode = "node";
  let isValue = false;
  let owner = 0;
  let nodeColumn = 0;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const number = index + 1;
    const indent = line.length - line.trimStart().length;
    const blank = line.trim() === "";
    let pos = 0;

    if (quote) {
      pos = closeQuote(line, 0, quote.char);
      if (pos < 0) continue;
      quote = null;
      mode = "after";
    } else if (block) {
      if (blank || indent > block.owner) continue;
      block = null;
    } else if (plain && flow.length === 0) {
      if (blank) continue;
      if (indent > plain.owner && !line.trimStart().startsWith("#")) continue;
      plain = null;
    }

    if (pos === 0 && flow.length === 0) {
      if (blank || line.trimStart().startsWith("#") || line.startsWith("%")) continue;
      const leading = line.slice(0, line.length - line.trimStart().length);
      if (leading.includes("\t")) {
        report(number, leading.indexOf("\t") + 1, "YAML syntax error: tab in indentation");
        continue;
      }
      if (/^\.\.\.(?:\s|$)/.test(line)) continue;
      mode = "node";
      isValue = false;
      owner = indent;
      pos = /^---(?:\s|$)/.test(line) ? 3 : indent;
    }

    while (pos < line.length) {
      const char = line[pos];
      if (space.test(char)) { pos++; continue; }
      if (char === "#" && (pos === 0 || space.test(line[pos - 1]))) break;
      if (char === "]" || char === "}") {
        const open = flow.pop();
        if (!open) {
          report(number, pos + 1, "YAML syntax error: unexpected closing bracket");
          break;
        }
        if (open.close !== char) report(number, pos + 1, "YAML syntax error: mismatched closing bracket");
        pos++;
        mode = "after";
        continue;
      }
      if (char === "," && flow.length > 0) { pos++; mode = "node"; isValue = false; continue; }
      const indicator = char === ":" &&
        (pos + 1 >= line.length || space.test(line[pos + 1]) || (flow.length > 0 && flowIndicator.test(line[pos + 1])));

      if (mode === "after") {
        if (!indicator) break;
        if (isValue && flow.length === 0) {
          report(number, pos + 1, "YAML syntax error: mapping values are not allowed here");
          break;
        }
        if (flow.length === 0) owner = nodeColumn;
        pos++;
        mode = "node";
        isValue = true;
        continue;
      }

      // A node starts here.
      if (char === "&" || char === "*") {
        const kind = char === "&" ? "anchor" : "alias";
        const name = /^[^\s,[\]{}]+/.exec(line.slice(pos + 1));
        if (!name) {
          report(number, pos + 1, `YAML syntax error: ${kind} without a name`);
          break;
        }
        report(number, pos + 1, `YAML ${kind} is not allowed`);
        nodeColumn = pos;
        pos += 1 + name[0].length;
        if (char === "*") mode = "after";
        continue;
      }
      if (char === "!") {
        pos += /^[^\s,[\]{}]*/.exec(line.slice(pos))[0].length;
        continue;
      }
      if (char === "'" || char === '"') {
        nodeColumn = pos;
        const end = closeQuote(line, pos + 1, char);
        if (end < 0) {
          quote = { char, line: number, column: pos + 1 };
          break;
        }
        pos = end;
        mode = "after";
        continue;
      }
      if (char === "[" || char === "{") {
        flow.push({ line: number, column: pos + 1, close: char === "[" ? "]" : "}" });
        pos++;
        continue;
      }
      if (flow.length === 0 && (char === "|" || char === ">")) {
        const header = /^[|>][1-9+-]{0,2}(?=\s|$)/.exec(line.slice(pos));
        if (header) {
          block = { owner };
          break;
        }
      }
      if ((char === "-" || char === "?") && (pos + 1 >= line.length || space.test(line[pos + 1]))) {
        if (flow.length === 0) owner = pos;
        pos++;
        isValue = false;
        continue;
      }
      if (indicator) {
        pos++;
        isValue = true;
        continue;
      }

      // A plain scalar: it ends at `: `, at ` #` or, in a flow collection, at a flow indicator.
      const start = pos;
      while (pos < line.length) {
        const next = line[pos];
        if (next === ":" && (pos + 1 >= line.length || space.test(line[pos + 1]) ||
          (flow.length > 0 && flowIndicator.test(line[pos + 1])))) break;
        if (next === "#" && space.test(line[pos - 1])) break;
        if (flow.length > 0 && flowIndicator.test(next)) break;
        pos++;
      }
      nodeColumn = start;
      mode = "after";
      if (pos >= line.length || line[pos] === "#") {
        if (flow.length === 0) plain = { owner };
        break;
      }
    }
  }
  if (quote) report(quote.line, quote.column, "YAML syntax error: unterminated quoted scalar");
  for (const open of flow) report(open.line, open.column, "YAML syntax error: unclosed flow collection");
  return found;
}

export function main(cwd = process.cwd()) {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd, encoding: "utf8", maxBuffer: 64 << 20,
  });
  if (listed.status !== 0) {
    console.error("Cannot list repository files");
    return 1;
  }
  let failed = false;
  for (const file of [...new Set(listed.stdout.split("\0").filter(Boolean))].sort()) {
    if (!selected.test(file)) continue;
    try {
      if (!statSync(`${cwd}/${file}`).isFile()) continue;
    } catch {
      continue;
    }
    for (const { line, column, message } of scan(readFileSync(`${cwd}/${file}`, "utf8"))) {
      console.error(`${file}:${line}:${column}: ${message}`);
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();

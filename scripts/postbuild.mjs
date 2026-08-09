/**
 * tsc does not emit a shebang, so the compiled entry point cannot be run as the
 * `bin` executable without one. Prepend it after every build and mark the file
 * executable. Idempotent: re-running never stacks a second shebang.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist", "main.js");
const source = readFileSync(entry, "utf8");
if (!source.startsWith("#!")) writeFileSync(entry, `#!/usr/bin/env node\n${source}`);
chmodSync(entry, 0o755);

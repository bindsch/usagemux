import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests and the launcher processes they spawn must never read or write the
// operator's real reading cache: point it at a private temporary directory.
const cacheDirectory = mkdtempSync(join(tmpdir(), "usagemux-test-cache-"));
process.env.USAGEMUX_CACHE_DIR = cacheDirectory;
process.on("exit", () => rmSync(cacheDirectory, { recursive: true, force: true }));

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import loadMarkdownReader from "@notras/markdown";

await loadMarkdownReader({
  module_or_path: await readFile(
    fileURLToPath(import.meta.resolve("@notras/markdown/reader.wasm"))
  ),
});

import loadMarkdownReader from "@notras/markdown";
import markdownWasm from "@notras/markdown/reader.wasm?url";

await loadMarkdownReader({ module_or_path: markdownWasm });

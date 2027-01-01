// First, so an error while a later import loads is logged: `./app` awaits the
// window's code as it loads, and a failure there stops this file's body.
import "@/lib/uncaught-errors";
import "./styles.css";
import { CSPProvider } from "@base-ui/react/csp-provider";
import loadMarkdownReader from "@notras/markdown";
import markdownWasm from "@notras/markdown/reader.wasm?url";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { styleNonce } from "@/lib/style-nonce";

import { App } from "./app";

if (import.meta.env.MODE === "smoke") {
  await import("@wdio/tauri-plugin");
}

await loadMarkdownReader({ module_or_path: markdownWasm });

const root = document.querySelector("#root");

if (root) {
  createRoot(root).render(
    <StrictMode>
      <CSPProvider nonce={styleNonce}>
        <App />
      </CSPProvider>
    </StrictMode>
  );
}

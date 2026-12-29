import "@/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";

import { Layout } from "@/layout";
import { closeTab, getTabState } from "@/lib/tabs/store";
import { closeNoteBrowser } from "@/lib/ui/note-browser";
import { closeNotePanel } from "@/lib/ui/note-panel";

const widthOf = (selector: string) => {
  const element = document.querySelector(selector);

  if (element === null) {
    throw new Error(`${selector} is missing.`);
  }

  return element.getBoundingClientRect().width;
};

async function dragDivider(name: string, offset: number) {
  const divider = screen.getByRole("separator", { name });
  const { height, left, top, width } = divider.getBoundingClientRect();
  const y = top + height / 2;

  // The group finds a divider by position, so the editor laid over its 1px line still starts the drag.
  await userEvent.dragAndDrop(divider, document.body, {
    force: true,
    sourcePosition: { x: width / 2, y: height / 2 },
    targetPosition: { x: left + width / 2 + offset, y },
  });
}

describe("side panels", () => {
  it("should resize each side panel while the other is closed", async () => {
    await page.viewport(960, 720);
    localStorage.removeItem("tabs");
    localStorage.removeItem("note-browser-width");
    localStorage.removeItem("note-panel-width");
    closeNoteBrowser();
    closeNotePanel();
    mockWindows("main");
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command === "index_status") {
        return { state: "ready" };
      }

      if (
        command === "list_folders" ||
        command === "list_notes" ||
        command === "list_tags" ||
        command === "take_pending_open"
      ) {
        return [];
      }

      if (command.startsWith("plugin:")) {
        return 0;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    onTestFinished(() => {
      for (const tab of getTabState().tabs) {
        closeTab(tab.id);
      }

      client.clear();
      clearMocks();
      localStorage.removeItem("tabs");
    });
    render(
      <QueryClientProvider client={client}>
        <Layout />
      </QueryClientProvider>
    );

    const [newNote] = await screen.findAllByRole("button", {
      name: /new note/u,
    });

    if (newNote === undefined) {
      throw new Error("new note action did not render");
    }

    await userEvent.click(newNote);
    await screen.findByRole("tab", { name: "untitled" });
    await userEvent.click(screen.getByRole("button", { name: "browse notes" }));

    await expect.poll(() => widthOf("#note-browser")).toBeGreaterThan(0);

    const browserWidth = widthOf("#note-browser");
    await dragDivider("resize note browser", 48);

    await expect
      .poll(() => widthOf("#note-browser"))
      .toBeGreaterThan(browserWidth);
    expect(widthOf("#note-panel")).toBe(0);
    expect(widthOf('[aria-label="resize note panel"]')).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "browse notes" }));

    await expect.poll(() => widthOf("#note-browser")).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "note panel" }));

    await expect.poll(() => widthOf("#note-panel")).toBeGreaterThan(0);

    const noteWidth = widthOf("#note-panel");
    await dragDivider("resize note panel", -48);

    await expect.poll(() => widthOf("#note-panel")).toBeGreaterThan(noteWidth);
    expect(widthOf("#note-browser")).toBe(0);
    expect(widthOf('[aria-label="resize note browser"]')).toBe(0);
  });
});

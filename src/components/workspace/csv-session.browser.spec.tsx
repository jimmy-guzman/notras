import "@/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { render, screen } from "@testing-library/react";
import { number, object, parse } from "valibot";
import { describe, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";

import { closeTab, getTabState, openTab, refreshTabs } from "@/lib/tabs/store";

import { CsvSession } from "./csv-session";

const PAGE = 256;
const WRAPPED = "a cell long enough to wrap onto more than one line ".repeat(4);

const PageArgs = object({ start: number() });

/** A csv tab whose pages land late, as they do from a disk. */
async function mountSheet(initial: number, text = "one line", delay = 50) {
  let rows = initial;
  let loaded = 0;

  await page.viewport(960, 720);
  mockIPC(async (command, args) => {
    if (command === "read_csv_if_moved") {
      return {
        header: ["id", "text"],
        page: PAGE,
        pages: Array.from(
          { length: Math.ceil(rows / PAGE) },
          (_, index) => index * PAGE
        ),
        probe: [["r0", text]],
        revision: `r${rows}`,
        rows,
      };
    }

    const { start } = parse(PageArgs, args);

    const { promise, resolve } = Promise.withResolvers<null>();

    setTimeout(resolve, delay, null);
    await promise;
    loaded += 1;

    return Array.from({ length: Math.min(PAGE, rows - start) }, (_, row) => [
      `r${start + row}`,
      text,
    ]);
  });

  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

  openTab("csv", "/data.csv", true);
  const id = getTabState().activeId;
  onTestFinished(() => {
    closeTab(id);
    client.clear();
    clearMocks();
  });
  render(
    <QueryClientProvider client={client}>
      <div className="relative h-150 w-200">
        <CsvSession active tab={{ id, kind: "csv", path: "/data.csv" }} />
      </div>
    </QueryClientProvider>
  );
  await screen.findByRole("columnheader", { name: "id" });

  const viewport = document.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]'
  );

  if (viewport === null) {
    throw new Error("The sheet has no viewport");
  }

  viewport.focus();

  return {
    /** Another app adds a row to the file. */
    append: () => {
      rows += 1;
      refreshTabs(() => true);
    },
    /** How many pages have been read. */
    reads: () => loaded,
    viewport,
  };
}

/** The text of the row under the header, and how far its top sits from the viewport's. */
function rowUnderHeader(viewport: HTMLElement) {
  const { top } = viewport.getBoundingClientRect();

  const row = [
    ...viewport.querySelectorAll<HTMLElement>("tr[data-index]"),
  ].find((drawn) => drawn.getBoundingClientRect().bottom > top + 1);

  return {
    name: row?.firstElementChild?.textContent,
    offset: Math.round((row?.getBoundingClientRect().top ?? 0) - top),
  };
}

/** How far the last row's bottom sits below the viewport's, or null until its text has loaded. */
function pastTheEnd(viewport: HTMLElement, rows: number) {
  const row = screen.queryByRole("cell", { name: `r${rows - 1}` });

  return row === null
    ? null
    : Math.max(
        row.getBoundingClientRect().bottom -
          viewport.getBoundingClientRect().bottom,
        0
      );
}

/** The row under the header once it holds still, since drawn rows settle over several frames. */
async function restingRow(viewport: HTMLElement) {
  let seen = "";

  await expect
    .poll(
      () => {
        const last = seen;

        seen = JSON.stringify(rowUnderHeader(viewport));

        return seen === last;
      },
      { interval: 100 }
    )
    .toBe(true);

  return rowUnderHeader(viewport);
}

describe("csv sheet in a real layout", () => {
  it("should draw rows that fit one line at the height it estimates", async () => {
    const rows = 1000;
    const { viewport } = await mountSheet(rows);

    // A row still loading is drawn at the estimate, so it would always match.
    const cell = await screen.findByRole("cell", { name: "r1" });
    const row = cell.closest("tr");
    const body = viewport.querySelector("table:not([aria-hidden]) tbody");

    expect(body?.getBoundingClientRect().height).toBeCloseTo(
      (row?.getBoundingClientRect().height ?? 0) * rows,
      -1
    );
  });

  it.each([
    { key: "{End}", kind: "one-line", rows: 1000, text: "one line" },
    { key: "{End}", kind: "wrapped", rows: 1000, text: WRAPPED },
    { key: "{End}", kind: "wrapped", rows: 100_000, text: WRAPPED },
    { key: "{End}", kind: "one-line", rows: 1_000_000, text: "one line" },
    { key: "{End}", kind: "wrapped", rows: 1_000_000, text: WRAPPED },
    {
      key: "{Meta>}{ArrowDown}{/Meta}",
      kind: "wrapped",
      rows: 100_000,
      text: WRAPPED,
    },
  ])(
    "should reach the last of $rows $kind rows with $key",
    async ({ key, rows, text }) => {
      const { viewport } = await mountSheet(rows, text);

      await userEvent.keyboard(key);

      await expect.poll(() => pastTheEnd(viewport, rows)).toBe(0);
    }
  );

  it.each([{ key: "{Home}" }, { key: "{Meta>}{ArrowUp}{/Meta}" }])(
    "should return to the first row with $key",
    async ({ key }) => {
      const { viewport } = await mountSheet(100_000, WRAPPED);

      await userEvent.keyboard("{End}");
      await screen.findByRole("cell", { name: "r99999" });
      await userEvent.keyboard(key);
      await screen.findByRole("cell", { name: "r0" });

      expect(viewport.scrollTop).toBe(0);
    }
  );

  it.each([
    { kind: "one-line", text: "one line" },
    { kind: "wrapped", text: WRAPPED },
  ])(
    "should stay on the last of the $kind rows once they load under a dragged scrollbar",
    async ({ text }) => {
      const rows = 1000;
      const { viewport } = await mountSheet(rows, text);

      viewport.scrollTop = viewport.scrollHeight;

      await expect.poll(() => pastTheEnd(viewport, rows)).toBe(0);
    }
  );

  it("should open a short file of wrapped rows at its top", async () => {
    const { viewport } = await mountSheet(9, WRAPPED);

    await expect
      .poll(() => viewport.scrollHeight)
      .toBeGreaterThan(viewport.clientHeight);
    expect(viewport.scrollTop).toBe(0);
  });

  it.each([{ rows: 60 }, { rows: 300 }])(
    "should keep the reader's row in a wrapped sheet of $rows when the file gains one",
    async ({ rows }) => {
      const { append, reads, viewport } = await mountSheet(rows, WRAPPED);

      await screen.findByRole("cell", { name: "r0" });
      viewport.scrollTop = viewport.scrollHeight * 0.6;

      const before = await restingRow(viewport);
      const seen = reads();

      append();

      await expect.poll(() => reads()).toBeGreaterThan(seen);

      expect(before.name).toMatch(/^r[1-9]/u);
      expect(await restingRow(viewport)).toStrictEqual(before);
    }
  );

  it.each([{ rows: 10 }, { rows: 11 }])(
    "should stay where a sheet of $rows rows was scrolled before they loaded",
    async ({ rows }) => {
      const { viewport } = await mountSheet(rows, WRAPPED, 300);

      viewport.scrollTop = 20;
      await screen.findByRole("cell", { name: "r0" });

      await expect.poll(() => viewport.scrollHeight).toBeGreaterThan(800);

      expect(viewport.scrollTop).toBe(20);
    }
  );

  it("should let go of the end when the sheet is scrolled up", async () => {
    const { viewport } = await mountSheet(1000, WRAPPED);

    await userEvent.keyboard("{End}");
    await screen.findByRole("cell", { name: "r999" });
    viewport.scrollTop -= 20_000;

    await expect.poll(() => pastTheEnd(viewport, 1000)).toBeNull();

    await screen.findAllByRole("cell", { name: /^r[678]\d\d$/u });

    expect(pastTheEnd(viewport, 1000)).toBeNull();
  });
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { NoteLabel } from "./note-label";

describe(NoteLabel, () => {
  it("should say when a note is pinned", () => {
    render(
      <NoteLabel
        note={{
          createdAt: new Date(0),
          folder: "work",
          path: "work/plan.md",
          pinned: true,
          snippet: null,
          tags: [],
          title: "plan",
          updatedAt: new Date(0),
        }}
      />
    );

    expect(screen.getByLabelText("pinned")).toBeInTheDocument();
  });

  it("should leave the folder to the matched path", () => {
    render(
      <NoteLabel
        note={{
          createdAt: new Date(0),
          folder: "work",
          matchedPath: "work/\u0001plan.md\u0002",
          path: "work/plan.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "Atlas",
          updatedAt: new Date(0),
        }}
      />
    );

    expect(screen.getByText("Atlas")).toBeInTheDocument();
    expect(screen.queryByText("work")).not.toBeInTheDocument();
  });

  it("should highlight the matched text in the title", () => {
    render(
      <NoteLabel
        note={{
          createdAt: new Date(0),
          folder: "",
          path: "needle.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "\u0001Needle\u0002 list",
          updatedAt: new Date(0),
        }}
      />
    );

    expect(screen.getByText("Needle").tagName).toBe("MARK");
    expect(screen.getByTitle("needle.md")).toHaveTextContent("Needle list");
  });
});

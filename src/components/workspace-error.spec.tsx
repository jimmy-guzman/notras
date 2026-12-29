import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { WorkspaceError } from "./workspace-error";

describe(WorkspaceError, () => {
  it("should say what failed and why, and offer to try again", () => {
    render(
      createElement(WorkspaceError, {
        reason: "Permission denied",
        retry: () => {},
      })
    );

    expect(
      screen.getByText("could not load the workspace")
    ).toBeInTheDocument();
    expect(screen.getByText("Permission denied")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "try again" })
    ).toBeInTheDocument();
  });

  it("should retry when asked", async () => {
    const user = userEvent.setup();
    const retry = vi.fn<() => void>();
    render(
      createElement(WorkspaceError, { reason: "Permission denied", retry })
    );
    await user.click(screen.getByRole("button", { name: "try again" }));

    expect(retry).toHaveBeenCalledOnce();
  });
});

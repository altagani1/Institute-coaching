// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";

import type { ClassStructureRow, SectionRow } from "../types";
import { ClassesStructureTable } from "./classes-structure-table";

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as never;

function section(
  id: string,
  classId: string,
  name: string,
  capacity: number,
): SectionRow {
  return { id, class_id: classId, name, capacity, version: 1 };
}

const rows: ClassStructureRow[] = [
  {
    id: "c9",
    klass: { id: "c9", name: "9th", level_order: 11, version: 1 },
    sections: [
      { section: section("s9a", "c9", "A", 40), enrolled: 38, overCapacity: false },
      { section: section("s9b", "c9", "B", 40), enrolled: 41, overCapacity: true },
    ],
    totalEnrolled: 79,
    totalCapacity: 80,
  },
  {
    id: "c10",
    klass: { id: "c10", name: "10th", level_order: 12, version: 1 },
    sections: [],
    totalEnrolled: 0,
    totalCapacity: 0,
  },
];

const noop = () => undefined;

function renderTable(
  overrides: Partial<Parameters<typeof ClassesStructureTable>[0]> = {},
) {
  return render(
    <TooltipProvider>
      <ClassesStructureTable
        rows={rows}
        canEdit
        canDelete
        online
        onAddClass={noop}
        onEditClass={noop}
        onDeleteClass={noop}
        onAddSection={noop}
        onEditSection={noop}
        onDeleteSection={noop}
        {...overrides}
      />
    </TooltipProvider>,
  );
}

describe("ClassesStructureTable", () => {
  it("renders classes with sections inline (enrolled / capacity)", () => {
    renderTable();
    expect(screen.getByText("9th")).toBeTruthy();
    expect(screen.getByText("Level 11")).toBeTruthy();
    expect(screen.getByText(/A · 38\/40/)).toBeTruthy();
    expect(screen.getByText(/B · 41\/40/)).toBeTruthy();
    expect(screen.getByText("79 / 80")).toBeTruthy();
    expect(screen.getByText("No sections yet")).toBeTruthy();
  });

  it("flags an over-capacity section (07 §1.7 advisory warning)", () => {
    renderTable();
    const overChip = screen.getByTestId("section-chip-s9b");
    expect(overChip.className).toContain("text-status-late");
    const okChip = screen.getByTestId("section-chip-s9a");
    expect(okChip.className).not.toContain("text-status-late");
  });

  it("filters instantly on class and section names", async () => {
    const user = userEvent.setup();
    renderTable();
    await user.type(screen.getByRole("searchbox"), "10th");
    expect(screen.queryByText("9th")).toBeNull();
    expect(screen.getByText("10th")).toBeTruthy();
  });

  it("opens the edit dialog callback when a section chip is clicked", async () => {
    const onEditSection =
      vi.fn<
        (row: ClassStructureRow, summary: ClassStructureRow["sections"][number]) => void
      >();
    const user = userEvent.setup();
    renderTable({ onEditSection });
    await user.click(screen.getByTestId("section-chip-s9a"));
    expect(onEditSection).toHaveBeenCalledTimes(1);
    expect(onEditSection.mock.calls[0]?.[1].section.id).toBe("s9a");
  });

  it("shows the empty state with the single obvious CTA", () => {
    renderTable({ rows: [] });
    expect(screen.getByText("No classes yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: /add class/i })).toBeTruthy();
  });

  it("renders skeleton rows while the mirror loads", () => {
    const { container } = renderTable({ rows: undefined });
    expect(container.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(
      0,
    );
  });
});

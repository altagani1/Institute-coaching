// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ColumnDef } from "@tanstack/react-table";
import { describe, expect, it, vi } from "vitest";

import { DataTable } from "@/components/data-table/data-table";

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as never;

interface StudentRow {
  id: string;
  name: string;
  admissionNo: string;
  [key: string]: unknown;
}

const columns: ColumnDef<StudentRow, never>[] = [
  { accessorKey: "name", header: "Name" },
  { accessorKey: "admissionNo", header: "Admission no" },
];

const data: StudentRow[] = [
  { id: "1", name: "Ali Raza", admissionNo: "ADM-001" },
  { id: "2", name: "Fatima Noor", admissionNo: "ADM-002" },
  { id: "3", name: "Ahmed Khan", admissionNo: "ADM-003" },
];

const searchableKeys = ["name", "admissionNo"] as const;

describe("DataTable", () => {
  it("renders rows and filters locally and instantly on searchableKeys", async () => {
    const user = userEvent.setup();
    render(
      <DataTable columns={columns} data={data} searchableKeys={searchableKeys} />,
    );
    expect(screen.getByText("Ali Raza")).toBeTruthy();
    expect(screen.getByText("Fatima Noor")).toBeTruthy();

    await user.type(screen.getByRole("searchbox"), "fatima");
    expect(screen.queryByText("Ali Raza")).toBeNull();
    expect(screen.getByText("Fatima Noor")).toBeTruthy();

    // Non-name key also matches (admission number).
    await user.clear(screen.getByRole("searchbox"));
    await user.type(screen.getByRole("searchbox"), "adm-003");
    expect(screen.getByText("Ahmed Khan")).toBeTruthy();
    expect(screen.queryByText("Fatima Noor")).toBeNull();
  });

  it("shows a no-results row for a search with no matches", async () => {
    const user = userEvent.setup();
    render(
      <DataTable columns={columns} data={data} searchableKeys={searchableKeys} />,
    );
    await user.type(screen.getByRole("searchbox"), "zzz");
    expect(screen.getByText(/No results for/)).toBeTruthy();
  });

  it("Enter in the search box opens the first filtered result", async () => {
    const user = userEvent.setup();
    const onRowClick = vi.fn();
    render(
      <DataTable
        columns={columns}
        data={data}
        searchableKeys={searchableKeys}
        onRowClick={onRowClick}
      />,
    );
    await user.type(screen.getByRole("searchbox"), "ahmed{Enter}");
    expect(onRowClick).toHaveBeenCalledWith(
      expect.objectContaining({ id: "3", name: "Ahmed Khan" }),
    );
  });

  it("'/' focuses the search box from the page body", async () => {
    const user = userEvent.setup();
    render(
      <DataTable columns={columns} data={data} searchableKeys={searchableKeys} />,
    );
    expect(document.activeElement).not.toBe(screen.getByRole("searchbox"));
    await user.keyboard("/");
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
  });

  it("row click and row Enter both activate the row", async () => {
    const user = userEvent.setup();
    const onRowClick = vi.fn();
    render(
      <DataTable columns={columns} data={data} onRowClick={onRowClick} />,
    );
    await user.click(screen.getByText("Ali Raza"));
    expect(onRowClick).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "1" }),
    );
    const row = screen.getByText("Fatima Noor").closest("tr");
    row?.focus();
    await user.keyboard("{Enter}");
    expect(onRowClick).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "2" }),
    );
  });

  it("renders skeleton rows while data is undefined (Dexie first paint)", () => {
    const { container } = render(
      <DataTable columns={columns} data={undefined} loadingRowCount={4} />,
    );
    expect(
      container.querySelectorAll('[data-slot="skeleton"]').length,
    ).toBe(4 * columns.length);
  });

  it("renders the empty-state slot for an empty scope, not for empty search", () => {
    render(
      <DataTable
        columns={columns}
        data={[]}
        emptyState={<p>Admit your first student</p>}
      />,
    );
    expect(screen.getByText("Admit your first student")).toBeTruthy();
  });

  it("marks _pending rows with the offline treatment", () => {
    const pendingData: StudentRow[] = [
      { ...data[0]!, _pending: true },
      data[1]!,
    ];
    render(<DataTable columns={columns} data={pendingData} />);
    const pendingRow = screen.getByText("Ali Raza").closest("tr");
    expect(pendingRow?.getAttribute("data-pending")).toBe("true");
    const calmRow = screen.getByText("Fatima Noor").closest("tr");
    expect(calmRow?.getAttribute("data-pending")).toBe("false");
  });

  it("sorts stably via the column header toggle", async () => {
    const user = userEvent.setup();
    render(
      <DataTable
        columns={[
          {
            accessorKey: "name",
            header: ({ column }) => (
              <button onClick={() => column.toggleSorting(false)}>
                Sort name
              </button>
            ),
          },
        ]}
        data={data}
      />,
    );
    await user.click(screen.getByText("Sort name"));
    const rows = screen.getAllByRole("row").slice(1); // drop header row
    const names = rows.map((row) => within(row).getAllByRole("cell")[0]?.textContent);
    expect(names).toEqual(["Ahmed Khan", "Ali Raza", "Fatima Noor"]);
  });
});

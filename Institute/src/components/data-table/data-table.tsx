"use client";

import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type Row,
  type SortingState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { SearchIcon } from "lucide-react";
import * as React from "react";

import { EmptyState } from "@/components/states/empty-state";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { useUiStore } from "@/stores/ui-store";

/**
 * The standard client-data table (06 §7, UI doctrine): data comes from
 * `useLiveData` over the Dexie mirror (pass `undefined` while loading — the
 * skeleton renders), a search-first toolbar filters locally and instantly
 * over `searchableKeys`, and rows virtualize automatically past
 * `virtualizeAbove` (default 50 — an institute can hold 5,000+ students).
 *
 * Keyboard: `/` focuses the search box anywhere on the page; `Enter` in the
 * search box opens the first result (via `onRowClick`).
 *
 * Memoize `columns` (module-level const or `React.useMemo`) — unstable
 * references reset table state every render.
 */

const DEFAULT_VIRTUALIZE_ABOVE = 50;
const ROW_HEIGHT: Record<"comfortable" | "compact", number> = {
  comfortable: 44,
  compact: 36,
};

export interface DataTableProps<T> {
  columns: ColumnDef<T, never>[];
  /** `undefined` = loading (Dexie first paint) → skeleton rows. */
  data: readonly T[] | undefined;
  /** Row fields the search box matches (lowercased substring, instant). */
  searchableKeys?: readonly (keyof T & string)[];
  searchPlaceholder?: string;
  /** Extra toolbar content (faceted filters, export menu). */
  toolbar?: React.ReactNode;
  /** Navigate/open on row activation (click or Enter). */
  onRowClick?: (row: T) => void;
  /** Stable row identity; defaults to `row.id` when present, else index. */
  getRowId?: (row: T) => string;
  /** Shown when `data` is empty and no search is active. */
  emptyState?: React.ReactNode;
  initialSorting?: SortingState;
  /** Row count above which the body virtualizes. */
  virtualizeAbove?: number;
  /** Scroll viewport max height (any CSS length). */
  maxHeight?: string;
  loadingRowCount?: number;
  className?: string;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  );
}

export function DataTable<T>({
  columns,
  data,
  searchableKeys,
  searchPlaceholder = "Search…",
  toolbar,
  onRowClick,
  getRowId,
  emptyState,
  initialSorting = [],
  virtualizeAbove = DEFAULT_VIRTUALIZE_ABOVE,
  maxHeight = "70vh",
  loadingRowCount = 8,
  className,
}: DataTableProps<T>) {
  const density = useUiStore((state) => state.density);
  const [sorting, setSorting] = React.useState<SortingState>(initialSorting);
  const [search, setSearch] = React.useState("");
  const searchRef = React.useRef<HTMLInputElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);

  const searchable = searchableKeys !== undefined && searchableKeys.length > 0;

  const globalFilterFn = React.useCallback(
    (row: Row<T>, _columnId: string, filterValue: string): boolean => {
      const needle = filterValue.trim().toLowerCase();
      if (needle === "") return true;
      return (searchableKeys ?? []).some((key) =>
        String(row.original[key] ?? "")
          .toLowerCase()
          .includes(needle),
      );
    },
    [searchableKeys],
  );

  const rowsInput = React.useMemo(() => [...(data ?? [])], [data]);

  // TanStack Table's instance API is un-memoizable by design; the React
  // Compiler skips this component — documented, expected behavior for v8.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable<T>({
    data: rowsInput,
    columns,
    state: { sorting, globalFilter: search },
    onSortingChange: setSorting,
    onGlobalFilterChange: setSearch,
    globalFilterFn,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    ...(getRowId !== undefined
      ? { getRowId }
      : {
          getRowId: (row: T, index: number) => {
            const id = (row as { id?: unknown }).id;
            return typeof id === "string" ? id : String(index);
          },
        }),
  });

  const rows = table.getRowModel().rows;
  const virtualize = rows.length > virtualizeAbove;
  const rowHeight = ROW_HEIGHT[density];

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 12,
    enabled: virtualize,
  });

  // `/` focuses search from anywhere on the page (UI doctrine).
  React.useEffect(() => {
    if (!searchable) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableTarget(event.target)
      ) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [searchable]);

  const activateRow = React.useCallback(
    (row: T) => onRowClick?.(row),
    [onRowClick],
  );

  const cellPadding = density === "compact" ? "py-1.5" : "py-2.5";
  const headerGroups = table.getHeaderGroups();
  const columnCount = columns.length;

  const renderRow = (row: Row<T>) => (
    <TableRow
      key={row.id}
      data-pending={(row.original as { _pending?: boolean })._pending === true}
      onClick={onRowClick === undefined ? undefined : () => activateRow(row.original)}
      onKeyDown={
        onRowClick === undefined
          ? undefined
          : (event) => {
              if (event.key === "Enter" && event.target === event.currentTarget) {
                event.preventDefault();
                activateRow(row.original);
              }
            }
      }
      tabIndex={onRowClick === undefined ? undefined : 0}
      className={cn(
        onRowClick !== undefined && "cursor-pointer",
        // 06 §9 row-level offline treatment: subtle dashed start-border.
        "data-[pending=true]:border-s-2 data-[pending=true]:border-s-muted-foreground/40 data-[pending=true]:border-dashed",
      )}
      style={virtualize ? { height: rowHeight } : undefined}
    >
      {row.getVisibleCells().map((cell) => (
        <TableCell key={cell.id} className={cn(cellPadding, "truncate")}>
          {flexRender(cell.column.columnDef.cell, cell.getContext())}
        </TableCell>
      ))}
    </TableRow>
  );

  const virtualItems = virtualizer.getVirtualItems();
  const paddingTop = virtualize ? (virtualItems[0]?.start ?? 0) : 0;
  const paddingBottom = virtualize
    ? virtualizer.getTotalSize() - (virtualItems.at(-1)?.end ?? 0)
    : 0;

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {(searchable || toolbar !== undefined) && (
        <div className="flex flex-wrap items-center gap-2">
          {searchable ? (
            <div className="relative min-w-48 flex-1 sm:max-w-xs">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                type="search"
                role="searchbox"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    const first = rows[0];
                    if (first !== undefined) {
                      event.preventDefault();
                      activateRow(first.original);
                    }
                  }
                }}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="pl-8"
              />
            </div>
          ) : null}
          {toolbar}
        </div>
      )}

      {data !== undefined && data.length === 0 && search === "" ? (
        (emptyState ?? <EmptyState title="Nothing here yet" />)
      ) : (
        <div
          ref={scrollRef}
          className="overflow-auto rounded-md border"
          style={{ maxHeight }}
        >
          <Table>
            <TableHeader className="sticky top-0 z-10 bg-background">
              {headerGroups.map((headerGroup) => (
                <TableRow key={headerGroup.id} className="hover:bg-transparent">
                  {headerGroup.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(
                            header.column.columnDef.header,
                            header.getContext(),
                          )}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {data === undefined ? (
                Array.from({ length: loadingRowCount }, (_, index) => (
                  <TableRow key={index}>
                    {Array.from({ length: columnCount }, (_, cellIndex) => (
                      <TableCell key={cellIndex} className={cellPadding}>
                        <Skeleton className="h-4 w-full max-w-40" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : rows.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={columnCount}
                    className="h-24 text-center text-muted-foreground"
                  >
                    No results for “{search}”.
                  </TableCell>
                </TableRow>
              ) : virtualize ? (
                <>
                  {paddingTop > 0 && (
                    <tr aria-hidden="true" style={{ height: paddingTop }} />
                  )}
                  {virtualItems.map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    return row === undefined ? null : renderRow(row);
                  })}
                  {paddingBottom > 0 && (
                    <tr aria-hidden="true" style={{ height: paddingBottom }} />
                  )}
                </>
              ) : (
                rows.map(renderRow)
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

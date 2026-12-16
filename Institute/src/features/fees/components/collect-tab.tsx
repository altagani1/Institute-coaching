"use client";

import { SearchIcon, UserIcon, XIcon } from "lucide-react";
import { useQueryState } from "nuqs";
import * as React from "react";
import { toast } from "sonner";

import { MoneyInput } from "@/components/forms";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AppError } from "@/lib/errors";
import { planAllocations } from "@/lib/fee-allocation";
import { formatPKR, paisaFromJSON, paisaToJSON } from "@/lib/money";
import { cn } from "@/lib/utils";
import { useOnlineStatus } from "@/hooks/use-online-status";
import type { OfflineDb } from "@/offline/db";

import { toAllocatable, type StudentDues } from "@/features/fees/dues-core";
import {
  useFeesSettings,
  useStudentDues,
  useStudentHeader,
  useStudentSearch,
  type AllocationPreviewLine,
  type StudentHeader,
} from "@/features/fees/hooks";
import { recordPaymentOffline } from "@/features/fees/mutations.offline";
import {
  PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  type PaymentMethod,
} from "@/features/fees/schemas/payments";

import { DuesPanel } from "./dues-panel";
import { PaymentResult } from "./payment-result";

/**
 * COLLECT PAYMENT — the receptionist's home screen (08 §1.6, POS-style,
 * fully offline). Keyboard-first flow, 3 interactions for a full-due cash
 * payment: type a few letters → **Enter** (select first match) → **Enter**
 * (amount is preselected at total due — record). `/` refocuses the search
 * from anywhere. Offline is identical and CALM: the slip prints with the
 * provisional number, a quiet pending chip, no banners.
 */

type Stage =
  | { kind: "search" }
  | { kind: "form"; student: StudentHeader }
  | {
      kind: "done";
      student: StudentHeader;
      paymentId: string;
      provisionalNo: string;
      amountPaisa: bigint;
      preview: AllocationPreviewLine[];
    };

export function CollectTab({ db }: { db: OfflineDb }) {
  const online = useOnlineStatus();
  const [rawStage, setStage] = React.useState<Stage>({ kind: "search" });
  const [query, setQuery] = React.useState("");
  const [highlight, setHighlight] = React.useState(0);
  const searchRef = React.useRef<HTMLInputElement>(null);

  // Deep-link prefill: /fees?student={id} (ledger's "Record payment") —
  // derived during render, no state juggling: while nothing was chosen
  // manually, a resolvable `student` param IS the selection.
  const [studentParam, setStudentParam] = useQueryState("student");
  const paramHeader = useStudentHeader(
    db,
    rawStage.kind === "search" && studentParam !== null ? studentParam : undefined,
  );
  const stage: Stage =
    rawStage.kind === "search" && paramHeader !== undefined
      ? { kind: "form", student: paramHeader }
      : rawStage;

  const results = useStudentSearch(db, stage.kind === "search" ? query : "");
  const matches = results ?? [];

  // Landing + `/` focus the collect search (06 doctrine, POS keyboard flow).
  const searching = stage.kind === "search";
  React.useEffect(() => {
    if (!searching) return;
    searchRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const editing =
        target instanceof HTMLElement &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target.isContentEditable);
      if (event.key === "/" && !editing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [searching]);

  const select = React.useCallback(
    (student: StudentHeader) => {
      setStage({ kind: "form", student });
      void setStudentParam(student.id);
    },
    [setStudentParam],
  );

  const reset = React.useCallback(() => {
    // Focus returns to the search (effect above) for the next family in line.
    setStage({ kind: "search" });
    setQuery("");
    setHighlight(0);
    void setStudentParam(null);
  }, [setStudentParam]);

  if (stage.kind === "done") {
    return (
      <div className="mx-auto max-w-xl">
        <PaymentResult
          db={db}
          online={online}
          paymentId={stage.paymentId}
          provisionalNo={stage.provisionalNo}
          studentName={stage.student.name}
          fallbackAmountPaisa={stage.amountPaisa}
          previewAllocations={stage.preview}
          onRecordAnother={reset}
        />
      </div>
    );
  }

  if (stage.kind === "form") {
    return (
      <div className="mx-auto max-w-xl space-y-4">
        <SelectedStudentCard student={stage.student} onClear={reset} />
        <CollectForm
          key={stage.student.id}
          db={db}
          student={stage.student}
          onRecorded={(done) => setStage(done)}
        />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl space-y-3">
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={searchRef}
          type="search"
          role="combobox"
          aria-expanded={matches.length > 0}
          aria-label="Search student"
          placeholder="Student name, admission #, or phone…  ( / )"
          className="h-12 pl-10 text-base"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlight(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setHighlight((index) => Math.min(index + 1, matches.length - 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setHighlight((index) => Math.max(index - 1, 0));
            } else if (event.key === "Enter") {
              const chosen = matches[highlight] ?? matches[0];
              if (chosen !== undefined) {
                event.preventDefault();
                select(chosen);
              }
            } else if (event.key === "Escape") {
              setQuery("");
            }
          }}
        />
      </div>

      {query.trim() === "" ? (
        <p className="px-1 text-sm text-muted-foreground">
          Find the student to see their dues — works offline.
        </p>
      ) : matches.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">
          No student matches “{query}”.
        </p>
      ) : (
        <ul className="divide-y rounded-md border" role="listbox" aria-label="Matches">
          {matches.map((student, index) => (
            <li key={student.id} role="option" aria-selected={index === highlight}>
              <button
                type="button"
                onClick={() => select(student)}
                onMouseEnter={() => setHighlight(index)}
                className={cn(
                  "flex w-full items-center gap-3 px-3 py-2.5 text-left",
                  index === highlight && "bg-muted",
                )}
              >
                <UserIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{student.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {[
                      student.admissionNo,
                      student.classLabel,
                      student.fatherName === "" ? "" : `s/o ${student.fatherName}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                {student.status !== "active" ? (
                  <StatusBadge status={student.status} label={student.status} />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SelectedStudentCard({
  student,
  onClear,
}: {
  student: StudentHeader;
  onClear: () => void;
}) {
  return (
    <div className="flex items-center gap-3 rounded-md border px-3 py-2">
      <UserIcon className="size-5 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{student.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {[student.admissionNo, student.classLabel].filter(Boolean).join(" · ")}
        </p>
      </div>
      {student.status !== "active" ? (
        <StatusBadge status={student.status} label={student.status} />
      ) : null}
      <Button variant="ghost" size="icon-sm" onClick={onClear} aria-label="Change student">
        <XIcon />
      </Button>
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Inline payment form (renders once dues are derived — amount pre-filled)
 * -------------------------------------------------------------------------- */

function CollectForm({
  db,
  student,
  onRecorded,
}: {
  db: OfflineDb;
  student: StudentHeader;
  onRecorded: (stage: Extract<Stage, { kind: "done" }>) => void;
}) {
  const { timezone } = useFeesSettings(db);
  const dues = useStudentDues(db, student.id);

  if (dues === undefined) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  return (
    <CollectFormInner
      db={db}
      student={student}
      dues={dues}
      timezone={timezone}
      onRecorded={onRecorded}
    />
  );
}

function CollectFormInner({
  db,
  student,
  dues,
  timezone,
  onRecorded,
}: {
  db: OfflineDb;
  student: StudentHeader;
  dues: StudentDues;
  timezone: string;
  onRecorded: (stage: Extract<Stage, { kind: "done" }>) => void;
}) {
  const totalDueString =
    dues.totalDuePaisa > 0n ? paisaToJSON(dues.totalDuePaisa) : "";
  const [amount, setAmount] = React.useState(totalDueString);
  const [method, setMethod] = React.useState<PaymentMethod>("cash");
  const [note, setNote] = React.useState("");
  const [pinned, setPinned] = React.useState<string | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const amountRef = React.useRef<HTMLInputElement>(null);

  // Landing focus: the amount field, preselected at total due — Enter records.
  React.useEffect(() => {
    amountRef.current?.focus();
    amountRef.current?.select();
  }, []);

  const amountPaisa = amount === "" ? 0n : paisaFromJSON(amount);
  const surplus =
    amountPaisa > dues.totalDuePaisa ? amountPaisa - dues.totalDuePaisa : 0n;
  const oldest = dues.openInvoices[0];

  const record = async (): Promise<void> => {
    if (busy || amountPaisa <= 0n) return;
    setBusy(true);
    try {
      // Capture-time allocation PREVIEW (same pure engine the server runs) —
      // shown on the slip until the authoritative allocations pull in.
      const preview = planAllocations(
        amountPaisa,
        dues.openInvoices.map(toAllocatable),
        pinned,
      ).lines.map((line) => ({
        invoiceId: line.invoiceId,
        amountPaisa: line.amountPaisa,
      }));

      const recorded = await recordPaymentOffline(db, {
        studentId: student.id,
        amountPaisa: paisaToJSON(amountPaisa),
        method,
        ...(pinned === undefined ? {} : { intendedInvoiceId: pinned }),
        ...(note.trim() === "" ? {} : { note: note.trim() }),
      });
      onRecorded({
        kind: "done",
        student,
        paymentId: recorded.paymentId,
        provisionalNo: recorded.provisionalNo,
        amountPaisa,
        preview,
      });
    } catch (error) {
      toast.error(
        error instanceof AppError
          ? error.message
          : "Could not record the payment — nothing was saved. Try again.",
        { description: error instanceof AppError ? error.code : undefined },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void record();
      }}
    >
      <DuesPanel
        dues={dues}
        timezone={timezone}
        pinnedInvoiceId={pinned}
        onPinInvoice={(invoiceId) => {
          setPinned(invoiceId);
          const target = dues.openInvoices.find((row) => row.id === invoiceId);
          setAmount(
            target !== undefined
              ? paisaToJSON(target.remainderPaisa)
              : totalDueString,
          );
          amountRef.current?.focus();
        }}
      />

      {dues.unsyncedPayments.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {dues.unsyncedPayments.length} payment
          {dues.unsyncedPayments.length === 1 ? "" : "s"} from this device will
          sync automatically — dues above already reflect them.
        </p>
      ) : null}

      <div className="space-y-2">
        <Label htmlFor="collect-amount">Amount</Label>
        <MoneyInput
          id="collect-amount"
          ref={amountRef}
          value={amount}
          onValueChange={(next) => setAmount(next)}
          className="[&_input]:h-12 [&_input]:text-lg"
          aria-label="Amount received"
        />
        <div className="flex flex-wrap gap-2">
          {dues.totalDuePaisa > 0n ? (
            <QuickChip
              label={`Total due · ${formatPKR(dues.totalDuePaisa)}`}
              active={amount === totalDueString && pinned === undefined}
              onClick={() => {
                setPinned(undefined);
                setAmount(totalDueString);
                amountRef.current?.focus();
              }}
            />
          ) : null}
          {oldest !== undefined && dues.openInvoices.length > 1 ? (
            <QuickChip
              label={`Oldest invoice · ${formatPKR(oldest.remainderPaisa)}`}
              active={pinned === oldest.id}
              onClick={() => {
                setPinned(oldest.id);
                setAmount(paisaToJSON(oldest.remainderPaisa));
                amountRef.current?.focus();
              }}
            />
          ) : null}
          <QuickChip
            label="Custom"
            active={false}
            onClick={() => {
              setAmount("");
              amountRef.current?.focus();
            }}
          />
        </div>
        {surplus > 0n ? (
          <p className="text-xs text-muted-foreground">
            {formatPKR(surplus)} above total due will be kept as advance credit.
          </p>
        ) : null}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="collect-method">Method</Label>
          <Select
            value={method}
            onValueChange={(value) => setMethod(value as PaymentMethod)}
          >
            <SelectTrigger id="collect-method" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PAYMENT_METHODS.map((value) => (
                <SelectItem key={value} value={value}>
                  {PAYMENT_METHOD_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="collect-note">Note (optional)</Label>
          <Input
            id="collect-note"
            value={note}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. paid by uncle"
          />
        </div>
      </div>

      <Button
        type="submit"
        size="lg"
        className="h-12 w-full text-base"
        disabled={busy || amountPaisa <= 0n}
        data-testid="record-payment"
      >
        {busy
          ? "Recording…"
          : amountPaisa > 0n
            ? `Record ${formatPKR(amountPaisa)}`
            : "Record payment"}
      </Button>
    </form>
  );
}

function QuickChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? "secondary" : "outline"}
      className="h-7 rounded-full px-3 text-xs"
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

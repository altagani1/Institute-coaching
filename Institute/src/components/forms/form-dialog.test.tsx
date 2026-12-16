// @vitest-environment jsdom
import { zodResolver } from "@hookform/resolvers/zod";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import * as React from "react";
import { useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ConfirmProvider } from "@/components/confirm";
import { FormDialog } from "@/components/forms/form-dialog";
import type { FormSubmitResult } from "@/components/forms/form-shell";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import type { ErrorEnvelope } from "@/lib/errors";

const schema = z.object({
  name: z.string().min(1, "Name is required"),
});
type Values = z.infer<typeof schema>;

function envelope(
  code: ErrorEnvelope["error"]["code"],
  message: string,
  details?: unknown,
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
      requestId: "req_test",
    },
  };
}

function Harness({
  onSubmit,
  onOpenChange = () => undefined,
}: {
  onSubmit: (values: Values) => Promise<FormSubmitResult<unknown>>;
  onOpenChange?: (open: boolean) => void;
}) {
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: "" },
  });
  return (
    <ConfirmProvider>
      <FormDialog
        open
        onOpenChange={onOpenChange}
        title="New class"
        form={form}
        onSubmit={onSubmit}
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormDialog>
    </ConfirmProvider>
  );
}

describe("FormDialog server-error mapping (06 §5)", () => {
  it("client Zod issues render inline and block submission", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Name is required")).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("server VAL_* issues map back onto the field via setError", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue({
      ok: false,
      error: envelope("VAL_INVALID_INPUT", "Input validation failed.", {
        issues: [
          { path: "name", code: "custom", message: "Name already taken" },
        ],
      }),
    });
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText("Name"), "Grade 5");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Name already taken")).toBeTruthy();
  });

  it("domain errors render as a top-of-form alert with the code", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue({
      ok: false,
      error: envelope(
        "CLS_DUPLICATE_NAME",
        "A class with this name already exists.",
      ),
    });
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText("Name"), "Grade 5");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("A class with this name already exists."),
    ).toBeTruthy();
    expect(screen.getByText("CLS_DUPLICATE_NAME")).toBeTruthy();
  });

  it("success (ActionResult ok) resets and closes; enqueue-style void succeeds too", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const onSubmit = vi.fn().mockResolvedValue({ ok: true, data: { id: "x" } });
    render(<Harness onSubmit={onSubmit} onOpenChange={onOpenChange} />);
    await user.type(screen.getByLabelText("Name"), "Grade 5");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

    onOpenChange.mockClear();
    const enqueueStyle = vi.fn().mockResolvedValue(undefined);
    render(<Harness onSubmit={enqueueStyle} onOpenChange={onOpenChange} />);
    const inputs = screen.getAllByLabelText("Name");
    await user.type(inputs[inputs.length - 1]!, "Grade 6");
    const saves = screen.getAllByRole("button", { name: "Save" });
    await user.click(saves[saves.length - 1]!);
    await waitFor(() => expect(enqueueStyle).toHaveBeenCalled());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("a thrown AppError-shaped failure surfaces as a form alert", async () => {
    const user = userEvent.setup();
    const { AppError } = await import("@/lib/errors");
    const onSubmit = vi
      .fn()
      .mockRejectedValue(
        new AppError("SUB_DUPLICATE_CODE", "Subject code already used.", 409),
      );
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText("Name"), "Physics");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Subject code already used.")).toBeTruthy();
  });

  it("dirty close asks for confirmation (discard guard)", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(<Harness onSubmit={vi.fn()} onOpenChange={onOpenChange} />);
    await user.type(screen.getByLabelText("Name"), "Unsaved");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});

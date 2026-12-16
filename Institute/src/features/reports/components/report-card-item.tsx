"use client";

import * as React from "react";

import { ComboBox } from "@/components/forms/combo-box";
import { DatePicker } from "@/components/forms/date-picker";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type {
  ReportMeta,
  ReportParamField,
  ReportPickerEntity,
} from "@/lib/report-catalog";
import type {
  PickerOption,
  ReportFormOptions,
} from "@/features/reports/queries";
import { ExportButtons } from "@/features/reports/components/export-buttons";

/**
 * One catalog card: name, description, the key's parameter form (pickers /
 * date / month / number fields from `lib/report-catalog.ts`), and format
 * buttons. Param state is local — the buttons build the export URL from it.
 */

function optionsFor(
  entity: ReportPickerEntity,
  options: ReportFormOptions,
): PickerOption[] {
  switch (entity) {
    case "batch":
      return options.batches;
    case "class":
      return options.classes;
    case "section":
      return options.sections;
    case "subject":
      return options.subjects;
    case "teacher":
      return options.teachers;
    case "student":
      return options.students;
    case "test-session":
      return options.testSessions;
    case "test":
      return options.tests;
    case "expense-category":
      return options.expenseCategories;
  }
}

function Field({
  reportKey,
  field,
  options,
  values,
  onChange,
  defaultDate,
}: {
  reportKey: string;
  field: ReportParamField;
  options: ReportFormOptions;
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
  defaultDate: string;
}) {
  const id = `${reportKey}-${field.name}`;
  const value = values[field.name] ?? "";

  if (field.kind === "picker") {
    let items = optionsFor(field.entity, options);
    // Dependent filtering: a section picker narrows to the chosen class.
    if (field.entity === "section") {
      const classId = values["classId"];
      if (classId !== undefined && classId !== "") {
        const filtered = items.filter((item) => item.parentId === classId);
        if (filtered.length > 0) items = filtered;
      }
    }
    return (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id}>
          {field.label}
          {field.required === true ? " *" : ""}
        </Label>
        <ComboBox
          id={id}
          options={items}
          value={value === "" ? undefined : value}
          onValueChange={(next) => onChange(field.name, next ?? "")}
          placeholder={`Select ${field.label.toLowerCase()}…`}
          clearable={field.required !== true}
        />
      </div>
    );
  }

  if (field.kind === "date") {
    return (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id}>
          {field.label}
          {field.required === true ? " *" : ""}
        </Label>
        <DatePicker
          id={id}
          value={value === "" ? undefined : value}
          onValueChange={(next) => onChange(field.name, next ?? "")}
          placeholder={defaultDate}
        />
      </div>
    );
  }

  if (field.kind === "month") {
    return (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id}>
          {field.label}
          {field.required === true ? " *" : ""}
        </Label>
        <Input
          id={id}
          type="month"
          value={value}
          onChange={(event) => onChange(field.name, event.target.value)}
        />
      </div>
    );
  }

  if (field.kind === "number") {
    return (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id}>{field.label}</Label>
        <Input
          id={id}
          type="number"
          min={1}
          max={100}
          value={value}
          placeholder={String(field.defaultValue ?? "")}
          onChange={(event) => onChange(field.name, event.target.value)}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{field.label}</Label>
      <ComboBox
        id={id}
        options={field.options.map((option) => ({
          value: option.value,
          label: option.label,
        }))}
        value={value === "" ? undefined : value}
        onValueChange={(next) => onChange(field.name, next ?? "")}
        placeholder="Any"
        clearable
      />
    </div>
  );
}

export function ReportCardItem({
  meta,
  options,
  defaultDate,
}: {
  meta: ReportMeta;
  options: ReportFormOptions;
  defaultDate: string;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});

  const onChange = React.useCallback((name: string, value: string) => {
    setValues((previous) => ({ ...previous, [name]: value }));
  }, []);

  const missingRequired = meta.params.some(
    (field) => field.required === true && (values[field.name] ?? "") === "",
  );

  return (
    <Card className="flex flex-col">
      <CardHeader>
        <CardTitle className="text-base">{meta.name}</CardTitle>
        <CardDescription>{meta.description}</CardDescription>
      </CardHeader>
      {meta.params.length > 0 ? (
        <CardContent className="grid flex-1 grid-cols-1 gap-3 sm:grid-cols-2">
          {meta.params.map((field) => (
            <Field
              key={field.name}
              reportKey={meta.key}
              field={field}
              options={options}
              values={values}
              onChange={onChange}
              defaultDate={defaultDate}
            />
          ))}
        </CardContent>
      ) : (
        <CardContent className="flex-1" />
      )}
      <CardFooter>
        <ExportButtons
          reportKey={meta.key}
          formats={meta.formats}
          params={values}
          missingRequired={missingRequired}
        />
      </CardFooter>
    </Card>
  );
}

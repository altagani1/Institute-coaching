/**
 * Shared form kit (06 §5) — module agents build every form from these plus
 * the shadcn `ui/form.tsx` field wiring. One schema, two parses (ADR-9):
 * `useForm({ resolver: zodResolver(moduleSchema) })`; the Server Action or
 * enqueuer re-parses the same schema.
 */
export {
  FormSheet,
} from "@/components/forms/form-sheet";
export { FormDialog } from "@/components/forms/form-dialog";
export {
  FormShellAlert,
  useFormShell,
  type FormAlert,
  type FormShellProps,
  type FormSubmitResult,
} from "@/components/forms/form-shell";
export { FormRow, FormSection } from "@/components/forms/form-layout";
export { SubmitButton } from "@/components/forms/submit-button";
export { ComboBox, type ComboBoxOption } from "@/components/forms/combo-box";
export {
  DatePicker,
  civilToLocalDate,
  localDateToCivil,
} from "@/components/forms/date-picker";
export {
  MoneyInput,
  displayToPaisaString,
  paisaStringToDisplay,
} from "@/components/forms/money-input";
export {
  PhoneInput,
  formatPkPhone,
  normalizePkPhone,
} from "@/components/forms/phone-input";

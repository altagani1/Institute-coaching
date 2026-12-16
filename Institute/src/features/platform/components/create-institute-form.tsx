"use client";

import * as React from "react";
import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRightIcon, Loader2Icon } from "lucide-react";
import { useForm } from "react-hook-form";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { createInstituteAction, type ProvisionedCredentials } from "../actions";
import { createInstituteSchema, suggestSlug } from "../schemas";
import { CredentialsPanel } from "./credentials-panel";

const TIMEZONES = [
  "Asia/Karachi",
  "Asia/Dubai",
  "Asia/Riyadh",
  "Asia/Kolkata",
  "Asia/Dhaka",
  "Europe/London",
  "UTC",
] as const;

type FormValues = {
  name: string;
  slug: string;
  timezone: string;
  adminEmail: string;
  adminFullName: string;
};

/**
 * Create-institute wizard (one screen + confirm-by-reveal): validates with
 * the same Zod schema the Server Action re-parses, provisions via the
 * 02 §17.2 service, then swaps to the one-time credentials panel.
 */
export function CreateInstituteForm() {
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [credentials, setCredentials] =
    React.useState<ProvisionedCredentials | null>(null);
  const [pending, startTransition] = React.useTransition();
  const slugEdited = React.useRef(false);

  const form = useForm<FormValues>({
    resolver: zodResolver(createInstituteSchema),
    defaultValues: {
      name: "",
      slug: "",
      timezone: "Asia/Karachi",
      adminEmail: "",
      adminFullName: "",
    },
  });

  function onSubmit(values: FormValues) {
    setServerError(null);
    startTransition(async () => {
      const result = await createInstituteAction(values);
      if (result.ok) {
        setCredentials(result.data);
      } else {
        const { code, message } = result.error.error;
        setServerError(
          code === "VAL_SLUG_TAKEN" || code === "VAL_EMAIL_TAKEN"
            ? message
            : "Something went wrong while creating the institute. Please try again.",
        );
      }
    });
  }

  if (credentials !== null) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Institute created</CardTitle>
          <CardDescription>
            {form.getValues("name")} is provisioned and ready to use.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CredentialsPanel credentials={credentials} />
        </CardContent>
        <CardFooter className="gap-2">
          <Button asChild>
            <Link href={`/institutes/${credentials.instituteId}` as never}>
              Open institute <ArrowRightIcon />
            </Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href="/institutes">Back to list</Link>
          </Button>
        </CardFooter>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>New institute</CardTitle>
        <CardDescription>
          Provisions the institute with default sequences, expense categories,
          grading scheme and its first admin account.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Form {...form}>
          <form
            onSubmit={(event) => void form.handleSubmit(onSubmit)(event)}
            className="flex flex-col gap-4"
            noValidate
          >
            {serverError !== null && (
              <Alert variant="destructive">
                <AlertDescription>{serverError}</AlertDescription>
              </Alert>
            )}

            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Institute name</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="Alfalah Academy"
                      {...field}
                      onChange={(event) => {
                        field.onChange(event);
                        if (!slugEdited.current) {
                          form.setValue(
                            "slug",
                            suggestSlug(event.target.value),
                          );
                        }
                      }}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="slug"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Slug</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="alfalah-academy"
                      {...field}
                      onChange={(event) => {
                        slugEdited.current = true;
                        field.onChange(event);
                      }}
                    />
                  </FormControl>
                  <FormDescription>
                    Lowercase letters, digits and hyphens — used in URLs.
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="timezone"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Timezone</FormLabel>
                  <Select
                    onValueChange={field.onChange}
                    defaultValue={field.value}
                  >
                    <FormControl>
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="Select a timezone" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {TIMEZONES.map((tz) => (
                        <SelectItem key={tz} value={tz}>
                          {tz}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="adminFullName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Admin full name</FormLabel>
                    <FormControl>
                      <Input placeholder="Ayesha Khan" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="adminEmail"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Admin email</FormLabel>
                    <FormControl>
                      <Input
                        type="email"
                        placeholder="admin@institute.example"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <FormDescription>
              A one-time temporary password is generated and shown on the next
              screen; the admin must change it on first sign-in.
            </FormDescription>

            <div className="flex gap-2">
              <Button type="submit" disabled={pending}>
                {pending && <Loader2Icon className="animate-spin" />}
                {pending ? "Creating…" : "Create institute"}
              </Button>
              <Button type="button" variant="ghost" asChild>
                <Link href="/institutes">Cancel</Link>
              </Button>
            </div>
          </form>
        </Form>
      </CardContent>
    </Card>
  );
}

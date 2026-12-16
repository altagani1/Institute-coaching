"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import { KeyRoundIcon, Loader2Icon, UserPlusIcon } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import {
  provisionAdminAction,
  resetAdminPasswordAction,
  type ProvisionedCredentials,
} from "../actions";
import { adminEmailSchema, adminFullNameSchema } from "../schemas";
import { CredentialsPanel } from "./credentials-panel";

export interface AdminRowProps {
  id: string;
  fullName: string;
  email: string;
  status: "active" | "disabled";
  mustChangePassword: boolean;
  lastLoginAt: string | null; // pre-formatted server-side
}

const addAdminFormSchema = z.object({
  fullName: adminFullNameSchema,
  email: adminEmailSchema,
});
type AddAdminValues = z.infer<typeof addAdminFormSchema>;

/**
 * Institute admins list + "add admin" dialog + per-row temp-password reset.
 * Fresh credentials render ONCE inside the card (CredentialsPanel) — they
 * are never fetchable again.
 */
export function InstituteAdminsCard({
  instituteId,
  admins,
}: {
  instituteId: string;
  admins: AdminRowProps[];
}) {
  const router = useRouter();
  const [credentials, setCredentials] =
    React.useState<ProvisionedCredentials | null>(null);
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [pending, startTransition] = React.useTransition();

  const form = useForm<AddAdminValues>({
    resolver: zodResolver(addAdminFormSchema),
    defaultValues: { fullName: "", email: "" },
  });

  function onAddAdmin(values: AddAdminValues) {
    setServerError(null);
    startTransition(async () => {
      const result = await provisionAdminAction({ instituteId, ...values });
      if (result.ok) {
        setCredentials(result.data);
        setDialogOpen(false);
        form.reset();
        router.refresh();
      } else {
        const { code, message } = result.error.error;
        setServerError(
          code === "VAL_EMAIL_TAKEN"
            ? message
            : "Something went wrong while adding the admin. Please try again.",
        );
      }
    });
  }

  function onResetPassword(userId: string) {
    startTransition(async () => {
      const result = await resetAdminPasswordAction({ instituteId, userId });
      if (result.ok) {
        setCredentials(result.data);
        toast.success(
          "Password reset. Every session of this admin was signed out.",
        );
        router.refresh();
      } else {
        toast.error("Could not reset the password. Please try again.");
      }
    });
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Admins</CardTitle>
          <CardDescription>
            Institute admin accounts. Password resets issue a one-time
            temporary password and sign the admin out everywhere.
          </CardDescription>
        </div>
        <Dialog
          open={dialogOpen}
          onOpenChange={(open) => {
            setDialogOpen(open);
            if (!open) setServerError(null);
          }}
        >
          <DialogTrigger asChild>
            <Button size="sm">
              <UserPlusIcon /> Add admin
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Add institute admin</DialogTitle>
              <DialogDescription>
                Creates an admin account with a one-time temporary password.
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form
                onSubmit={(event) => void form.handleSubmit(onAddAdmin)(event)}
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
                  name="fullName"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Full name</FormLabel>
                      <FormControl>
                        <Input placeholder="Ayesha Khan" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email</FormLabel>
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
                <Button type="submit" disabled={pending}>
                  {pending && <Loader2Icon className="animate-spin" />}
                  {pending ? "Adding…" : "Add admin"}
                </Button>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {credentials !== null && (
          <CredentialsPanel credentials={credentials} />
        )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Last sign-in</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {admins.map((admin) => (
              <TableRow key={admin.id}>
                <TableCell className="font-medium">{admin.fullName}</TableCell>
                <TableCell>{admin.email}</TableCell>
                <TableCell>
                  <div className="flex gap-1">
                    <Badge
                      variant={
                        admin.status === "active" ? "secondary" : "destructive"
                      }
                    >
                      {admin.status}
                    </Badge>
                    {admin.mustChangePassword && (
                      <Badge variant="outline">temp password</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {admin.lastLoginAt ?? "Never"}
                </TableCell>
                <TableCell>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button size="sm" variant="ghost" disabled={pending}>
                        <KeyRoundIcon /> Reset password
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>
                          Reset {admin.fullName}&apos;s password?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          A new one-time temporary password is generated and
                          every active session of this admin is signed out.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => onResetPassword(admin.id)}
                        >
                          Reset password
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </TableCell>
              </TableRow>
            ))}
            {admins.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={5}
                  className="text-center text-muted-foreground"
                >
                  No admin accounts yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

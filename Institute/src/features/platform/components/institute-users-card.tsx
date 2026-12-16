"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  KeyRoundIcon,
  Loader2Icon,
  ShieldCheckIcon,
  UserPlusIcon,
  UserXIcon,
} from "lucide-react";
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
  deactivateInstituteUserAction,
  provisionInstituteUserAction,
  resetInstituteUserPasswordAction,
  setInstituteUserRoleAction,
  type ProvisionedCredentials,
} from "../actions";
import {
  adminEmailSchema,
  adminFullNameSchema,
  instituteUserRoleSchema,
  type InstituteUserRole,
} from "../schemas";
import { CredentialsPanel } from "./credentials-panel";

export interface InstituteUserRowProps {
  id: string;
  fullName: string;
  email: string;
  role: InstituteUserRole;
  status: "active" | "disabled";
  mustChangePassword: boolean;
  lastLoginAt: string | null; // pre-formatted server-side
}

const addUserFormSchema = z.object({
  fullName: adminFullNameSchema,
  email: adminEmailSchema,
  role: instituteUserRoleSchema,
});
type AddUserValues = z.infer<typeof addUserFormSchema>;

const ROLE_LABELS: Record<InstituteUserRole, string> = {
  admin: "Institute admin",
  teacher: "Teacher",
  receptionist: "Receptionist",
};

/**
 * Platform-scoped institute user list + role assignment and account controls.
 * Fresh credentials render ONCE inside the card (CredentialsPanel) — they
 * are never fetchable again.
 */
export function InstituteUsersCard({
  instituteId,
  users,
}: {
  instituteId: string;
  users: InstituteUserRowProps[];
}) {
  const router = useRouter();
  const [credentials, setCredentials] =
    React.useState<ProvisionedCredentials | null>(null);
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [pending, startTransition] = React.useTransition();

  const [roleEdits, setRoleEdits] = React.useState<
    Record<string, InstituteUserRole>
  >({});
  const form = useForm<AddUserValues>({
    resolver: zodResolver(addUserFormSchema),
    defaultValues: { fullName: "", email: "", role: "admin" },
  });

  function onAddUser(values: AddUserValues) {
    setServerError(null);
    startTransition(async () => {
      const result = await provisionInstituteUserAction({
        instituteId,
        ...values,
      });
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
            : "Something went wrong while adding the account. Please try again.",
        );
      }
    });
  }

  function onResetPassword(userId: string) {
    startTransition(async () => {
      const result = await resetInstituteUserPasswordAction({
        instituteId,
        userId,
      });
      if (result.ok) {
        setCredentials(result.data);
        toast.success(
          "Password reset. Every session of this account was signed out.",
        );
        router.refresh();
      } else {
        toast.error("Could not reset the password. Please try again.");
      }
    });
  }

  function onSaveRole(user: InstituteUserRowProps) {
    const role = roleEdits[user.id] ?? user.role;
    startTransition(async () => {
      const result = await setInstituteUserRoleAction({
        instituteId,
        userId: user.id,
        role,
      });
      if (result.ok) {
        setRoleEdits((current) => {
          const next = { ...current };
          delete next[user.id];
          return next;
        });
        toast.success(`${user.fullName}'s role was updated.`);
        router.refresh();
      } else {
        toast.error(result.error.error.message);
      }
    });
  }

  function onDeactivate(user: InstituteUserRowProps) {
    startTransition(async () => {
      const result = await deactivateInstituteUserAction({
        instituteId,
        userId: user.id,
      });
      if (result.ok) {
        toast.success(`${user.fullName}'s account was deactivated.`);
        router.refresh();
      } else {
        toast.error(result.error.error.message);
      }
    });
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Institute accounts</CardTitle>
          <CardDescription>
            Create accounts, assign predefined roles, reset passwords, or
            deactivate access. Each role uses the application&apos;s fixed
            permission matrix.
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
              <UserPlusIcon /> Add account
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Add institute account</DialogTitle>
              <DialogDescription>
                Creates an account with a one-time temporary password and the
                selected role&apos;s predefined permissions.
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form
                onSubmit={(event) => void form.handleSubmit(onAddUser)(event)}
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
                          placeholder="name@institute.example"
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="role"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Role</FormLabel>
                      <FormControl>
                        <select
                          className="bg-background w-full rounded-md border px-3 py-2 text-sm"
                          {...field}
                        >
                          {Object.entries(ROLE_LABELS).map(([role, label]) => (
                            <option key={role} value={role}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button type="submit" disabled={pending}>
                  {pending && <Loader2Icon className="animate-spin" />}
                  {pending ? "Adding…" : "Add account"}
                </Button>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {credentials !== null && (
          <CredentialsPanel
            credentials={credentials}
            title="Account credentials — shown once"
          />
        )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Last sign-in</TableHead>
              <TableHead>Manage</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((user) => {
              const selectedRole = roleEdits[user.id] ?? user.role;
              return (
                <TableRow key={user.id}>
                  <TableCell className="font-medium">{user.fullName}</TableCell>
                  <TableCell>{user.email}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <select
                        aria-label={`Role for ${user.fullName}`}
                        className="bg-background rounded-md border px-2 py-1 text-sm"
                        value={selectedRole}
                        disabled={pending}
                        onChange={(event) => {
                          const parsed = instituteUserRoleSchema.safeParse(
                            event.target.value,
                          );
                          if (parsed.success) {
                            setRoleEdits((current) => ({
                              ...current,
                              [user.id]: parsed.data,
                            }));
                          }
                        }}
                      >
                        {Object.entries(ROLE_LABELS).map(([role, label]) => (
                          <option key={role} value={role}>
                            {label}
                          </option>
                        ))}
                      </select>
                      {selectedRole !== user.role && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() => onSaveRole(user)}
                        >
                          <ShieldCheckIcon /> Save
                        </Button>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex gap-1">
                      <Badge
                        variant={
                          user.status === "active" ? "secondary" : "destructive"
                        }
                      >
                        {user.status}
                      </Badge>
                      {user.mustChangePassword && (
                        <Badge variant="outline">temp password</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {user.lastLoginAt ?? "Never"}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button size="sm" variant="ghost" disabled={pending}>
                            <KeyRoundIcon /> Reset password
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>
                              Reset {user.fullName}&apos;s password?
                            </AlertDialogTitle>
                            <AlertDialogDescription>
                              A one-time temporary password will be generated
                              and every active session will be signed out.
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() => onResetPassword(user.id)}
                            >
                              Reset password
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={pending}
                            aria-label={`Deactivate ${user.fullName}`}
                          >
                            <UserXIcon /> Deactivate
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>
                              Deactivate {user.fullName}&apos;s account?
                            </AlertDialogTitle>
                            <AlertDialogDescription>
                              The account will be soft-deleted, all active
                              sessions revoked, and its audit history preserved.
                              An institute must retain at least one active
                              admin.
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() => onDeactivate(user)}
                            >
                              Deactivate account
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
            {users.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={6}
                  className="text-muted-foreground text-center"
                >
                  No institute accounts yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

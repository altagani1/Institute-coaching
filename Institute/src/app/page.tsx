import { redirect } from "next/navigation";

/** The app lives under the (institute) shell; `/` forwards to the dashboard. */
export default function RootPage() {
  redirect("/dashboard");
}

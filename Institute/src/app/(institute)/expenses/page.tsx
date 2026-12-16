import type { Metadata } from "next";

import { ExpensesScreen } from "@/features/expenses/components/expenses-screen";

export const metadata: Metadata = {
  title: "Expenses",
};

/**
 * Class-B offline shell (06 §2.1): a static page composing one client
 * island; vouchers/categories/salaries read the Dexie mirror inside
 * `ExpensesScreen`, recurring templates load online (category O).
 */
export default function ExpensesPage() {
  return <ExpensesScreen />;
}

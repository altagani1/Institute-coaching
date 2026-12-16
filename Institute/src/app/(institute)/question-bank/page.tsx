import type { Metadata } from "next";

import { QuestionBankScreen } from "@/features/question-bank/components/question-bank-screen";

export const metadata: Metadata = {
  title: "Question Bank",
};

/**
 * /question-bank (08 §4, 10-ai.md): static page composing one client
 * island. The module is ONLINE-ONLY (category O — reads/writes are Server
 * Actions; nothing mirrors to Dexie); the screen itself renders an
 * explanatory empty state offline, and the AI panel degrades to a setup
 * hint without `ANTHROPIC_API_KEY`.
 */
export default function QuestionBankPage() {
  return <QuestionBankScreen />;
}

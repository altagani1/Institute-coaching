"use client";

import { CloudOffIcon, LockIcon } from "lucide-react";
import * as React from "react";

import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/states/empty-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";

import {
  useClassOptions,
  useQuestionBankScope,
  useSubjectOptions,
} from "../hooks";
import { AiTab } from "./ai-tab";
import { PapersTab } from "./papers-tab";
import { QuestionsTab } from "./questions-tab";
import { TopicsTab } from "./topics-tab";

/**
 * /question-bank (08 §4, 10-ai.md): the ONLINE-ONLY assessment-content
 * surface — question bank browse/author, topic taxonomy, paper builder
 * (manual + random blueprint) and the AI panel (generation + draft review).
 * Offline the whole screen degrades to an explanatory empty state (sync spec
 * §10: category O — no mirror, no outbox); pickers still come from the local
 * master-table mirror.
 */

export const questionBankKeys = {
  all: ["question-bank"] as const,
  questions: (filters: Record<string, string | undefined>) =>
    [...questionBankKeys.all, "questions", filters] as const,
  topics: (subjectId?: string) =>
    [...questionBankKeys.all, "topics", subjectId ?? "*"] as const,
  papers: () => [...questionBankKeys.all, "papers"] as const,
  paper: (paperId: string) =>
    [...questionBankKeys.all, "paper", paperId] as const,
  aiAvailability: () => [...questionBankKeys.all, "ai-availability"] as const,
  aiDrafts: () => [...questionBankKeys.all, "ai-drafts"] as const,
};

export function QuestionBankScreen() {
  const scope = useQuestionBankScope();
  const online = useOnlineStatus();
  const canRead = usePermission("question-bank:read");
  const canCreate = usePermission("question-bank:create");

  const subjectOptions = useSubjectOptions(scope?.db, scope?.role) ?? [];
  const classOptions = useClassOptions(scope?.db) ?? [];

  const [tab, setTab] = React.useState("questions");

  return (
    <>
      <PageHeader
        title="Question Bank"
        description="Question bank, topic taxonomy and paper generation."
      />
      {!canRead ? (
        <EmptyState
          icon={LockIcon}
          title="No access"
          description="Your role does not include question-bank access."
        />
      ) : !online ? (
        <EmptyState
          icon={CloudOffIcon}
          title="You're offline"
          description="The question bank is online-only — paper content never syncs to devices. Reconnect to browse or author questions."
        />
      ) : (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="questions">Questions</TabsTrigger>
            <TabsTrigger value="topics">Topics</TabsTrigger>
            <TabsTrigger value="papers">Papers</TabsTrigger>
            <TabsTrigger value="ai">AI generation</TabsTrigger>
          </TabsList>
          <TabsContent value="questions">
            <QuestionsTab
              subjectOptions={subjectOptions}
              canCreate={canCreate}
            />
          </TabsContent>
          <TabsContent value="topics">
            <TopicsTab
              subjectOptions={subjectOptions}
              classOptions={classOptions}
              canCreate={canCreate}
            />
          </TabsContent>
          <TabsContent value="papers">
            <PapersTab
              subjectOptions={subjectOptions}
              classOptions={classOptions}
              canCreate={canCreate}
            />
          </TabsContent>
          <TabsContent value="ai">
            <AiTab
              subjectOptions={subjectOptions}
              classOptions={classOptions}
              canCreate={canCreate}
            />
          </TabsContent>
        </Tabs>
      )}
    </>
  );
}

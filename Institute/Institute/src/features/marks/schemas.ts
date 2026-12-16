import { z } from "zod";

/**
 * Marks-module Server-Action input schemas. The offline `marks.enterMarks`
 * wire contract lives in `src/lib/marks.ts` (isomorphic — both the enqueuer
 * and the rebase handler parse it); this file holds only the ONLINE-ONLY
 * intents (08 §6.4–§6.5: publication and result history are category O).
 */

export const publishResultsSchema = z.object({
  testSessionId: z.uuid(),
});
export type PublishResultsInput = z.infer<typeof publishResultsSchema>;

export const listStudentReportCardsSchema = z.object({
  studentId: z.uuid(),
});
export type ListStudentReportCardsInput = z.infer<
  typeof listStudentReportCardsSchema
>;

/** One row of the student profile Results tab (published sessions only). */
export interface StudentReportCardSummary {
  reportCardId: string;
  testSessionId: string;
  sessionName: string;
  sessionType: string;
  /** Civil `'YYYY-MM-DD'` session range (display only). */
  startDate: string;
  endDate: string;
  totalObtained: number;
  totalMaximum: number;
  percentBp: number;
  grade: string;
  rankInSection: number | null;
  sectionCohort: number | null;
  publishedAt: string;
  /** True when any entry changed after publish (08 §6.6 "under correction"). */
  underCorrection: boolean;
}

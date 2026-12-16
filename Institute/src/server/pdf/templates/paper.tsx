import "server-only";

import { StyleSheet, Text, View } from "@react-pdf/renderer";

import { DocShell, LetterHead } from "@/server/pdf/components";

/**
 * Question paper + answer key templates (08 §4.3, 03 §10.2): institute
 * letterhead, session/class header, instructions, numbered questions with
 * marks, MCQ options grid; the answer key is a SEPARATE document, never
 * embedded in the student-facing paper.
 *
 * Stems arrive as PLAIN TEXT (htmlToPlainText upstream) — react-pdf renders
 * text, not HTML. Every render carries the 08 §4.3(e) footer watermark
 * ("Finalized by … · variant") via DocShell's footerNote.
 */

export interface PaperPdfOption {
  label: string; // "A", "B", …
  body: string;
  isCorrect: boolean;
}

export interface PaperPdfQuestion {
  number: number;
  body: string;
  marks: number;
  questionType: "mcq" | "short" | "long" | "true_false";
  options: PaperPdfOption[];
  /** Answer-key content: model answer / correct option / True–False. */
  answerText: string | null;
}

export interface PaperPdfSection {
  label: string;
  questions: PaperPdfQuestion[];
}

export interface PaperPdfData {
  instituteName: string;
  instituteAddress?: string;
  institutePhone?: string;
  timezone: string;
  title: string;
  subjectName: string;
  className: string;
  totalMarks: number;
  durationMinutes: number;
  sections: PaperPdfSection[];
  finalizedByName: string | null;
  generatedAt?: Date;
}

const styles = StyleSheet.create({
  metaRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 2,
    fontSize: 9.5,
  },
  metaStrong: { fontWeight: 700 },
  titleBlock: { alignItems: "center", marginBottom: 8 },
  paperTitle: { fontSize: 12.5, fontWeight: 700 },
  keyBanner: {
    alignSelf: "center",
    marginTop: 2,
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: 2,
    color: "#b91c1c",
  },
  instructions: {
    borderWidth: 0.75,
    borderColor: "#9ca3af",
    borderRadius: 2,
    padding: 6,
    marginBottom: 10,
    fontSize: 8.5,
    color: "#374151",
  },
  sectionHeading: {
    fontSize: 11,
    fontWeight: 700,
    marginTop: 10,
    marginBottom: 4,
    textDecoration: "underline",
  },
  questionRow: { flexDirection: "row", marginBottom: 4 },
  questionNumber: { width: 24, fontWeight: 700 },
  questionBody: { flex: 1, paddingRight: 8 },
  questionMarks: { width: 44, textAlign: "right", color: "#6b7280" },
  optionsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginLeft: 24,
    marginBottom: 4,
  },
  optionCell: { width: "50%", flexDirection: "row", paddingRight: 8, marginBottom: 2 },
  optionLabel: { width: 18, fontWeight: 700 },
  optionBody: { flex: 1 },
  answerRule: {
    marginLeft: 24,
    marginBottom: 6,
    borderBottomWidth: 0.5,
    borderBottomColor: "#d1d5db",
    height: 14,
  },
  keyAnswer: {
    marginLeft: 24,
    marginBottom: 6,
    color: "#166534",
  },
});

function AnswerRuling({ questionType }: { questionType: PaperPdfQuestion["questionType"] }) {
  // Subjective sections get ruled answer space (08 §4.3); long > short.
  const lines = questionType === "long" ? 6 : questionType === "short" ? 3 : 0;
  if (lines === 0) return null;
  return (
    <>
      {Array.from({ length: lines }, (_, index) => (
        <View key={index} style={styles.answerRule} />
      ))}
    </>
  );
}

function QuestionBlock({
  question,
  answerKey,
}: {
  question: PaperPdfQuestion;
  answerKey: boolean;
}) {
  return (
    <View wrap={false}>
      <View style={styles.questionRow}>
        <Text style={styles.questionNumber}>{question.number}.</Text>
        <Text style={styles.questionBody}>{question.body}</Text>
        <Text style={styles.questionMarks}>[{question.marks}]</Text>
      </View>
      {question.options.length > 0 ? (
        <View style={styles.optionsGrid}>
          {question.options.map((option) => (
            <View key={option.label} style={styles.optionCell}>
              <Text style={styles.optionLabel}>{option.label}.</Text>
              <Text style={styles.optionBody}>
                {option.body}
                {answerKey && option.isCorrect ? "  ✓" : ""}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {answerKey ? (
        question.answerText !== null ? (
          <Text style={styles.keyAnswer}>Answer: {question.answerText}</Text>
        ) : null
      ) : (
        <AnswerRuling questionType={question.questionType} />
      )}
    </View>
  );
}

export function PaperDocument({
  data,
  answerKey = false,
}: {
  data: PaperPdfData;
  /** true → the separate answer-key artifact (`?key=1`). */
  answerKey?: boolean;
}) {
  const footerNote =
    data.finalizedByName !== null
      ? `Finalized by ${data.finalizedByName}`
      : undefined;
  return (
    <DocShell
      title={answerKey ? `Answer key — ${data.title}` : data.title}
      size="A4"
      timeZone={data.timezone}
      {...(data.generatedAt !== undefined ? { generatedAt: data.generatedAt } : {})}
      {...(footerNote !== undefined ? { footerNote } : {})}
    >
      <LetterHead
        instituteName={data.instituteName}
        {...(data.instituteAddress !== undefined
          ? { addressLine: data.instituteAddress }
          : {})}
        {...(data.institutePhone !== undefined
          ? { phone: data.institutePhone }
          : {})}
      />

      <View style={styles.titleBlock}>
        <Text style={styles.paperTitle}>{data.title}</Text>
        {answerKey ? <Text style={styles.keyBanner}>ANSWER KEY</Text> : null}
      </View>

      <View style={styles.metaRow}>
        <Text>
          Class: <Text style={styles.metaStrong}>{data.className}</Text>
        </Text>
        <Text>
          Subject: <Text style={styles.metaStrong}>{data.subjectName}</Text>
        </Text>
      </View>
      <View style={styles.metaRow}>
        <Text>
          Time allowed:{" "}
          <Text style={styles.metaStrong}>{data.durationMinutes} minutes</Text>
        </Text>
        <Text>
          Total marks: <Text style={styles.metaStrong}>{data.totalMarks}</Text>
        </Text>
      </View>

      {!answerKey ? (
        <View style={styles.instructions}>
          <Text>
            Instructions: Attempt all questions. Write your name and roll
            number on the answer sheet. Marks for each question are shown in
            brackets. For multiple-choice questions, circle the correct
            option.
          </Text>
        </View>
      ) : null}

      {data.sections.map((section) => (
        <View key={section.label}>
          <Text style={styles.sectionHeading}>{section.label}</Text>
          {section.questions.map((question) => (
            <QuestionBlock
              key={question.number}
              question={question}
              answerKey={answerKey}
            />
          ))}
        </View>
      ))}
    </DocShell>
  );
}

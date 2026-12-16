import "server-only";

import { StyleSheet, Text, View } from "@react-pdf/renderer";

import type { ReportCardData } from "@/server/services/marks/report-card";

import {
  DocShell,
  KeyValueTable,
  LetterHead,
  SignatureRow,
} from "@/server/pdf/components";
import type { PdfDocumentElement } from "@/server/pdf/render";

/**
 * Report-card template (08 §6.5) — rendered ON DEMAND by
 * `GET /api/v1/exports/report-cards/{reportCardId}`. Pure presentation over
 * the FROZEN `report_cards.snapshot` (grades/ranks were computed once at
 * publish; this template never recomputes): institute letterhead, student
 * identity block, per-subject marks table (max / obtained / % / grade /
 * section rank), totals + overall grade + both ranks, remarks line and a
 * signature row. An "UNDER CORRECTION" banner appears when any entry changed
 * after publish (derived flag, 08 §6.6 — the printed card must say so).
 */

const styles = StyleSheet.create({
  sessionTitle: {
    fontSize: 12,
    fontWeight: 700,
    textAlign: "center",
    marginBottom: 2,
  },
  sessionMeta: {
    fontSize: 8,
    textAlign: "center",
    color: "#555555",
    marginBottom: 10,
  },
  correctionBanner: {
    borderWidth: 1,
    borderColor: "#b45309",
    color: "#b45309",
    fontSize: 8,
    textAlign: "center",
    paddingVertical: 3,
    marginBottom: 8,
  },
  table: { marginTop: 10, borderTopWidth: 1, borderColor: "#222222" },
  headerRow: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderColor: "#222222",
    paddingVertical: 4,
    fontWeight: 700,
  },
  row: {
    flexDirection: "row",
    borderBottomWidth: 0.5,
    borderColor: "#bbbbbb",
    paddingVertical: 4,
  },
  colSubject: { flexGrow: 1, flexBasis: 0, paddingRight: 4 },
  colNum: { width: 52, textAlign: "right" },
  colGrade: { width: 44, textAlign: "center" },
  totalsRow: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderColor: "#222222",
    paddingVertical: 5,
    fontWeight: 700,
  },
  summary: {
    marginTop: 12,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  summaryBox: {
    borderWidth: 1,
    borderColor: "#222222",
    paddingVertical: 6,
    paddingHorizontal: 10,
    alignItems: "center",
    minWidth: 100,
  },
  summaryLabel: { fontSize: 7, color: "#555555" },
  summaryValue: { fontSize: 13, fontWeight: 700, marginTop: 2 },
  remarks: { marginTop: 14, fontSize: 9 },
});

function formatPercentBp(valueBp: number | null): string {
  if (valueBp === null) return "—";
  return `${(valueBp / 100).toFixed(2)}%`;
}

function formatRank(rank: number | null, cohort: number): string {
  if (rank === null) return "—";
  return cohort > 0 ? `${rank} of ${cohort}` : String(rank);
}

export function ReportCardDocument(data: ReportCardData): PdfDocumentElement {
  const { snapshot } = data;
  return (
    <DocShell
      title={`Report card — ${data.studentName} — ${snapshot.session.name}`}
      size="A4"
      timeZone={data.timeZone}
    >
      <LetterHead instituteName={data.instituteName} />
      <Text style={styles.sessionTitle}>{snapshot.session.name}</Text>
      <Text style={styles.sessionMeta}>
        {snapshot.session.startDate} to {snapshot.session.endDate}
      </Text>
      {data.underCorrection ? (
        <Text style={styles.correctionBanner}>
          RESULTS UNDER CORRECTION — entries changed after publication; a
          corrected card will follow republish.
        </Text>
      ) : null}
      <KeyValueTable
        rows={[
          { label: "Student", value: data.studentName },
          { label: "Admission #", value: data.admissionNo ?? "—" },
          {
            label: "Class / Section",
            value: `${data.className} – ${data.sectionName}` +
              (data.rollNo === null ? "" : `  ·  Roll ${data.rollNo}`),
          },
        ]}
      />

      <View style={styles.table}>
        <View style={styles.headerRow}>
          <Text style={styles.colSubject}>Subject</Text>
          <Text style={styles.colNum}>Max</Text>
          <Text style={styles.colNum}>Obtained</Text>
          <Text style={styles.colNum}>%</Text>
          <Text style={styles.colGrade}>Grade</Text>
          <Text style={styles.colNum}>Rank</Text>
        </View>
        {snapshot.subjects.map((line) => (
          <View key={line.testId} style={styles.row} wrap={false}>
            <Text style={styles.colSubject}>{line.subjectName}</Text>
            <Text style={styles.colNum}>{line.totalMarks}</Text>
            <Text style={styles.colNum}>
              {line.isAbsent ? "ABS" : String(line.obtainedMarks ?? 0)}
            </Text>
            <Text style={styles.colNum}>{formatPercentBp(line.percentBp)}</Text>
            <Text style={styles.colGrade}>{line.grade ?? "—"}</Text>
            <Text style={styles.colNum}>
              {line.sectionRank === null ? "—" : String(line.sectionRank)}
            </Text>
          </View>
        ))}
        <View style={styles.totalsRow}>
          <Text style={styles.colSubject}>Total</Text>
          <Text style={styles.colNum}>{snapshot.totals.maximum}</Text>
          <Text style={styles.colNum}>{snapshot.totals.obtained}</Text>
          <Text style={styles.colNum}>
            {formatPercentBp(snapshot.totals.percentBp)}
          </Text>
          <Text style={styles.colGrade}>{snapshot.totals.grade}</Text>
          <Text style={styles.colNum} />
        </View>
      </View>

      <View style={styles.summary}>
        <View style={styles.summaryBox}>
          <Text style={styles.summaryLabel}>PERCENTAGE</Text>
          <Text style={styles.summaryValue}>
            {formatPercentBp(snapshot.totals.percentBp)}
          </Text>
        </View>
        <View style={styles.summaryBox}>
          <Text style={styles.summaryLabel}>GRADE</Text>
          <Text style={styles.summaryValue}>{snapshot.totals.grade}</Text>
        </View>
        <View style={styles.summaryBox}>
          <Text style={styles.summaryLabel}>SECTION POSITION</Text>
          <Text style={styles.summaryValue}>
            {formatRank(snapshot.ranks.section.rank, snapshot.ranks.section.cohort)}
          </Text>
        </View>
        <View style={styles.summaryBox}>
          <Text style={styles.summaryLabel}>CLASS POSITION</Text>
          <Text style={styles.summaryValue}>
            {formatRank(snapshot.ranks.class.rank, snapshot.ranks.class.cohort)}
          </Text>
        </View>
      </View>

      <Text style={styles.remarks}>
        Remarks: {data.remarks ?? "________________________________________"}
      </Text>
      <SignatureRow labels={["Class teacher", "Principal", "Parent"]} />
    </DocShell>
  );
}

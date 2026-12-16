import { describe, expect, it } from "vitest";

import {
  createCsvStream,
  csvRecordsFromReport,
  csvResponseHeaders,
  csvStreamFromReport,
  encodeCsvField,
  encodeCsvRow,
} from "@/server/exports/csv";
import type { TabularReport } from "@/server/exports/tabular";

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

async function drainText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder().decode(await drain(stream));
}

describe("encodeCsvField (RFC 4180)", () => {
  it("passes plain fields through unquoted", () => {
    expect(encodeCsvField("Ahmed Khan")).toBe("Ahmed Khan");
    expect(encodeCsvField("")).toBe("");
    expect(encodeCsvField("with space ")).toBe("with space ");
  });

  it("quotes fields containing commas", () => {
    expect(encodeCsvField("Khan, Ahmed")).toBe('"Khan, Ahmed"');
  });

  it("quotes and doubles embedded double quotes", () => {
    expect(encodeCsvField('the "best" student')).toBe('"the ""best"" student"');
    expect(encodeCsvField('"')).toBe('""""');
  });

  it("quotes fields containing newlines (LF, CR, CRLF)", () => {
    expect(encodeCsvField("line1\nline2")).toBe('"line1\nline2"');
    expect(encodeCsvField("line1\rline2")).toBe('"line1\rline2"');
    expect(encodeCsvField("line1\r\nline2")).toBe('"line1\r\nline2"');
  });

  it("leaves unicode unquoted (quoting is structural, not charset)", () => {
    expect(encodeCsvField("عائشہ خان")).toBe("عائشہ خان");
    expect(encodeCsvField("naïve café ☕")).toBe("naïve café ☕");
  });
});

describe("encodeCsvRow", () => {
  it("joins with commas and terminates with CRLF", () => {
    expect(encodeCsvRow(["a", "b", "c"])).toBe("a,b,c\r\n");
  });

  it("emits an empty record as a bare CRLF", () => {
    expect(encodeCsvRow([])).toBe("\r\n");
  });

  it("round-trips a pathological row", () => {
    expect(encodeCsvRow(['a,"b"', "c\nd", "ٹیسٹ"])).toBe(
      '"a,""b""","c\nd",ٹیسٹ\r\n',
    );
  });
});

describe("createCsvStream", () => {
  it("prepends the UTF-8 BOM by default", async () => {
    const bytes = await drain(createCsvStream([["a"]]));
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes.slice(3))).toBe("a\r\n");
  });

  it("omits the BOM when disabled", async () => {
    const text = await drainText(createCsvStream([["a", "b"]], { bom: false }));
    expect(text).toBe("a,b\r\n");
  });

  it("streams async row sources in order", async () => {
    async function* rows(): AsyncGenerator<readonly string[]> {
      yield ["r1c1", "r1c2"];
      await Promise.resolve();
      yield ["r2,x", "r2c2"];
    }
    const text = await drainText(createCsvStream(rows(), { bom: false }));
    expect(text).toBe('r1c1,r1c2\r\n"r2,x",r2c2\r\n');
  });

  it("preserves unicode through encode/decode", async () => {
    const text = await drainText(
      createCsvStream([["عائشہ", "Zoë"]], { bom: false }),
    );
    expect(text).toBe("عائشہ,Zoë\r\n");
  });
});

describe("csvRecordsFromReport", () => {
  const report: TabularReport = {
    key: "students-roster",
    title: "Student roster",
    sections: [
      {
        columns: [
          { header: "Name" },
          { header: "Fee", kind: "money" },
          { header: "Joined", kind: "date" },
          { header: "Age", kind: "number" },
        ],
        rows: [
          ["Khan, Ahmed", 250050n, "2026-04-01", 14],
          ['Say "hi"', null, null, null],
        ],
        totals: ["Total", 250050n, null, null],
      },
      {
        heading: "Second section",
        columns: [{ header: "Only" }],
        rows: [["x"]],
      },
    ],
  };

  it("emits headers, converts money to decimal rupees, blanks nulls", () => {
    const records = [...csvRecordsFromReport(report)];
    expect(records).toEqual([
      ["Name", "Fee", "Joined", "Age"],
      ["Khan, Ahmed", "2500.50", "2026-04-01", "14"],
      ['Say "hi"', "", "", ""],
      ["Total", "2500.50", "", ""],
      [],
      ["Second section"],
      ["Only"],
      ["x"],
    ]);
  });

  it("streams to well-formed CSV text", async () => {
    const text = await drainText(csvStreamFromReport(report, { bom: false }));
    expect(
      text.startsWith('Name,Fee,Joined,Age\r\n"Khan, Ahmed",2500.50,'),
    ).toBe(true);
    expect(text).toContain('"Say ""hi""",,,\r\n');
    expect(text.endsWith("x\r\n")).toBe(true);
  });
});

describe("csvResponseHeaders", () => {
  it("sets content type, attachment disposition, and no-store", () => {
    const headers = csvResponseHeaders("students-roster-2026-07-26");
    expect(headers).toMatchObject({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition":
        'attachment; filename="students-roster-2026-07-26.csv"',
      "Cache-Control": "private, no-store",
    });
  });

  it("falls back to ASCII + RFC 5987 for non-ASCII filenames", () => {
    const headers = csvResponseHeaders("رجسٹر") as Record<string, string>;
    expect(headers["Content-Disposition"]).toContain('filename="_____.csv"');
    expect(headers["Content-Disposition"]).toContain("filename*=UTF-8''");
  });
});

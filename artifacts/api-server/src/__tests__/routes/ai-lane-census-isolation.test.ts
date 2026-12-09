/**
 * A census belongs to the TASK it was started in.
 *
 * The assistant keeps one task lane per conversation, and a mail census is a
 * multi-minute, resumable piece of work whose parsed rows and cursor live in a
 * cache under a key. That key used to be built from the scan arguments alone, so
 * a census started in one conversation was found, continued and REPORTED from
 * another — the operator asked about a different task and was handed the first
 * task's item ranking. The job list had the same shape: it was keyed by phone,
 * so a running census from one task was offered as "your job" in every other.
 *
 * These tests pin the lane boundary: a scan started in lane A is not resumed in
 * lane B, and a job started in lane A is not listed in lane B. They also pin the
 * compatibility rule that makes the change safe to deploy mid-census: a key built
 * WITHOUT a lane is byte-identical to the pre-lane form, so a census that was
 * already running when this shipped still resumes on its own cursor.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/test";

const scanEmails = vi.fn();
const extractPdfText = vi.fn<(b: Buffer) => Promise<string>>();

vi.mock("../../modules/ai-assistant/email", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  scanEmails,
  extractPdfText,
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: any, val: any) => ({ __eq: [col, val] }),
  and: (...args: any[]) => ({ __and: args }),
  or: (...args: any[]) => ({ __or: args }),
  isNull: (col: any) => ({ __isNull: col }),
  inArray: (col: any, val: any) => ({ __in: [col, val] }),
  gte: (col: any, val: any) => ({ __gte: [col, val] }),
  desc: (col: any) => ({ __desc: col }),
  sql: Object.assign((..._a: unknown[]) => ({ sql: true }), { join: () => ({}) }),
}));

vi.mock("../../shared/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const scanSessionsTable = { __t: "sessions", key: "key", session: "session" };
const jobsTable = {
  __t: "jobs",
  id: "id",
  phone: "phone",
  topicId: "topicId",
  kind: "kind",
  status: "status",
  question: "question",
  params: "params",
  progress: "progress",
  result: "result",
  error: "error",
  jobKey: "jobKey",
  attempts: "attempts",
  startedAt: "startedAt",
  finishedAt: "finishedAt",
  createdAt: "createdAt",
};

const sessions = new Map<string, unknown>();
const jobRows: any[] = [];
let nextJobId = 1;

function matches(row: any, w: any): boolean {
  if (!w) return true;
  if (w.__and) return w.__and.every((x: any) => matches(row, x));
  if (w.__or) return w.__or.some((x: any) => matches(row, x));
  if (w.__eq) return row[w.__eq[0]] === w.__eq[1];
  if (w.__isNull) return row[w.__isNull] === null || row[w.__isNull] === undefined;
  if (w.__in) return w.__in[1].includes(row[w.__in[0]]);
  if (w.__gte) return row[w.__gte[0]] >= w.__gte[1];
  return true;
}

vi.mock("@workspace/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  aiAssistantScanSessionsTable: scanSessionsTable,
  aiAssistantJobsTable: jobsTable,
  db: {
    insert: (table: any) => ({
      values: (v: any) => {
        if (table.__t === "sessions") {
          sessions.set(v.key, v.session);
          return { onConflictDoUpdate: async () => undefined };
        }
        const row = { id: nextJobId++, createdAt: new Date(), attempts: 0, ...v };
        jobRows.push(row);
        return { returning: async () => [row] };
      },
    }),
    select: () => ({
      from: (table: any) => ({
        where: (w: any) => {
          const source =
            table.__t === "sessions"
              ? [...sessions.entries()].map(([key, session]) => ({ key, session }))
              : jobRows;
          const rows = source.filter((r: any) => matches(r, w));
          const done = Promise.resolve(rows);
          return {
            orderBy: () => ({ limit: (n: number) => Promise.resolve(rows.slice(0, n)) }),
            limit: (n: number) => Promise.resolve(rows.slice(0, n)),
            then: done.then.bind(done),
          } as any;
        },
      }),
    }),
    update: () => ({
      set: (v: any) => ({
        where: async (w: any) => {
          for (const r of jobRows) if (matches(r, w)) Object.assign(r, v);
          return jobRows;
        },
      }),
    }),
    delete: () => ({ where: async () => undefined }),
  },
}));

const { clearScanCache, scanCacheKey, itemScanKey } =
  await import("../../modules/ai-assistant/email");
const { runItemScan } = await import("../../modules/ai-assistant/item-scan-session");
const { createJob, listJobs, censusJobOpts } = await import("../../modules/ai-assistant/jobs");
const { laneKey } = await import("../../modules/ai-assistant/lanes");

const PHONE = "201000000000";
const LANE_A = laneKey(PHONE, "topic-a");
const LANE_B = laneKey(PHONE, "topic-b");

function census(msgs: Array<{ uid: number }>, matched: number) {
  return {
    matched,
    returned: msgs.length,
    emails: msgs.map((m) => ({
      uid: m.uid,
      mailbox: "info@cortoba-supplies.com",
      folder: "inbox",
      from: "noreply@egyptian-drilling.com",
      to: "info@cortoba-supplies.com",
      subject: `EDC PO ${m.uid}`,
      date: "2026-09-22T10:00:00Z",
      numbers: [],
    })),
    byMailbox: { "info@cortoba-supplies.com": matched },
    byMonth: {},
    bySender: [],
    numbers: [],
    distinctNumbers: 0,
    numbersTruncated: false,
    attachmentCoverage: {
      messages: msgs.length,
      scanned: msgs.length,
      readable: msgs.length,
      unreadable: 0,
      attachments: msgs.length,
      truncated: false,
    },
    attachmentMessages: msgs.map((m) => ({
      uid: m.uid,
      mailbox: "info@cortoba-supplies.com",
      folder: "inbox",
      subject: `EDC PO ${m.uid}`,
      attachments: [
        { filename: "po.pdf", mimeType: "application/pdf", content: Buffer.from("pdf") },
      ],
    })),
  };
}

const pool = [1, 2, 3, 4].map((uid) => ({ uid }));
const ARGS = { mailbox: "*" as const };

describe("a census belongs to its task lane", () => {
  beforeEach(() => {
    clearScanCache();
    sessions.clear();
    jobRows.length = 0;
    nextJobId = 1;
    scanEmails.mockReset();
    extractPdfText.mockReset();
    extractPdfText.mockResolvedValue("Quantity UOM Part No Line Item\n1 5 Each X-1 THING\n");
    scanEmails.mockImplementation(async (opts: { attachmentSkip?: number }) => {
      const skip = opts.attachmentSkip ?? 0;
      return census(pool.slice(skip, skip + 2), 4);
    });
  });

  it("keys one census per lane, and keeps the pre-lane key when there is no lane", () => {
    const a = itemScanKey({ ...ARGS }, LANE_A);
    const b = itemScanKey({ ...ARGS }, LANE_B);
    expect(a).not.toBe(b);
    // The compatibility rule: a lane-less key is EXACTLY the old key, which is
    // what lets a census that was running before this change still resume.
    expect(itemScanKey({ ...ARGS })).toBe(scanCacheKey("items", { ...ARGS }));
  });

  it("does not resume lane A's census from lane B", async () => {
    const keyA = itemScanKey({ ...ARGS }, LANE_A);
    const keyB = itemScanKey({ ...ARGS }, LANE_B);

    // A zero deadline means "one window this call" — the shape a cut scan has.
    const firstA = await runItemScan(keyA, ARGS, 0);
    expect(firstA.session.nextSkip).toBe(2);
    expect(firstA.session.complete).toBe(false);

    // The same lane continues where it stopped…
    const secondA = await runItemScan(keyA, ARGS, 0);
    expect(secondA.session.nextSkip).toBe(4);
    const skips = scanEmails.mock.calls.map((c: any[]) => c[0]?.attachmentSkip ?? 0);
    expect(skips).toEqual([0, 2]);

    // …and a DIFFERENT lane starts its own census from the beginning instead of
    // inheriting lane A's cursor (and its parsed rows).
    const firstB = await runItemScan(keyB, ARGS, 0);
    expect(firstB.session.nextSkip).toBe(2);
    const skipsAfterB = scanEmails.mock.calls.map((c: any[]) => c[0]?.attachmentSkip ?? 0);
    expect(skipsAfterB).toEqual([0, 2, 0]);
    expect(firstB.session.items).toHaveLength(firstA.session.items.length);
  });

  it("keeps a job in the lane that started it, and out of every other lane's list", async () => {
    await createJob({
      phone: PHONE,
      topicId: "topic-a",
      kind: "email_census",
      question: "حصر بنود البريد",
      params: { ...ARGS },
      run: async () => undefined,
    });
    await createJob({
      phone: PHONE,
      topicId: "topic-b",
      kind: "email_census",
      question: "حصر تاني",
      params: { ...ARGS },
      run: async () => undefined,
    });
    // A row created before lanes existed.
    jobRows.push({
      id: nextJobId++,
      phone: PHONE,
      topicId: null,
      kind: "email_census",
      status: "running",
      createdAt: new Date(),
      attempts: 0,
    });

    const a = await listJobs(PHONE, 10, "topic-a");
    const b = await listJobs(PHONE, 10, "topic-b");
    const legacy = await listJobs(PHONE, 10);

    expect(a).toHaveLength(1);
    expect(a[0].topicId).toBe("topic-a");
    expect(b).toHaveLength(1);
    expect(b[0].topicId).toBe("topic-b");
    // A lane-less turn sees only the lane-less rows — never another lane's work.
    expect(legacy).toHaveLength(1);
    expect(legacy[0].topicId).toBeNull();
  });

  it("gives each lane its own census job, so two tasks cannot dedupe into one", () => {
    const opts = {
      phone: PHONE,
      question: "حصر بنود البريد",
      args: { ...ARGS },
      finish: async () => undefined,
      runBatch: async () => ({ session: {} }),
    };
    const a = censusJobOpts({ ...opts, topicId: "topic-a" });
    const b = censusJobOpts({ ...opts, topicId: "topic-b" });
    const legacy = censusJobOpts({ ...opts });
    expect(a.jobKey).not.toBe(b.jobKey);
    expect(a.topicId).toBe("topic-a");
    // The legacy key is unchanged, so an in-flight pre-lane job keeps its dedupe.
    expect(legacy.jobKey).toBe(`census:*:::::::`);
  });
});

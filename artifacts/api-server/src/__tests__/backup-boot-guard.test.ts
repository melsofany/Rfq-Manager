import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Live (20 Dec 2026): the boot compensation retried the daily dump on every
// start. The dump took Postgres down, the connection initDb was using died with
// it, and the boot never finished — so a restart loop kept the service at 503.
// A boot must not run a dump that already failed today, and BACKUP_ENABLED=false
// must stop the scheduler without touching the Drive credentials.

const dbQueries = vi.hoisted(() => [] as string[]);
vi.mock("@workspace/db", () => ({
  pool: {
    query: async (sql: string) => {
      dbQueries.push(sql);
      if (sql.includes("information_schema")) return { rows: [{ table_name: "suppliers" }] };
      return { rows: [] };
    },
    connect: async () => ({
      query: async () => ({ rows: [{ ok: true }] }),
      release: () => {},
    }),
  },
}));

const driveFiles = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
}));
vi.mock("googleapis", () => ({
  google: {
    auth: { GoogleAuth: class {} },
    drive: vi.fn(() => ({ files: driveFiles })),
  },
}));

const store = vi.hoisted(() => ({
  startBackupRun: vi.fn(async () => 1),
  finishBackupRun: vi.fn(async () => {}),
  bumpBackupAttempts: vi.fn(),
  hasSuccessfulBackupToday: vi.fn(async () => false),
  hasBackupAttemptToday: vi.fn(async () => false),
  loadBackupSettings: vi.fn(async () => ({
    retentionDays: 30,
    hourUtc: 0,
    alertsEnabled: true,
    recipients: [],
    lastAlertAt: null,
    lastAlertFingerprint: null,
  })),
  tryAcquireBackupLock: vi.fn(async () => async () => {}),
  getBackupCounts: vi.fn(async () => ({ success: 0, failed: 0 })),
  getLastBackup: vi.fn(async () => null),
  getLastSuccessfulBackup: vi.fn(async () => null),
  listRecentBackups: vi.fn(async () => []),
}));
vi.mock("../modules/backup/store", () => store);

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../shared/logger", () => ({ logger: loggerMock }));
vi.mock("../modules/backup/alerts", () => ({ sendBackupFailureAlert: vi.fn(async () => ({})) }));

import { backupEnabled, scheduleDailyBackup } from "../modules/backup/service";

const dumpReads = () => dbQueries.filter((q) => q.includes("SELECT * FROM"));

describe("backup kill switch", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgres://test");
    vi.stubEnv("GOOGLE_ACCOUNT_BASE_64", Buffer.from("{}").toString("base64"));
    vi.stubEnv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", "0APNCUmMhL81RUk9PVA");
    vi.stubEnv("BACKUP_LOCK_RETRY_MS", "0");
    dbQueries.length = 0;
    vi.clearAllMocks();
    store.hasBackupAttemptToday.mockResolvedValue(false);
    store.hasSuccessfulBackupToday.mockResolvedValue(false);
    driveFiles.list.mockResolvedValue({ data: { files: [] } });
    driveFiles.get.mockResolvedValue({ data: { id: "f1", name: "f", size: 1, trashed: false } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is on unless BACKUP_ENABLED says otherwise", () => {
    expect(backupEnabled()).toBe(true);
    for (const off of ["false", "FALSE", "0", "off", "no"]) {
      vi.stubEnv("BACKUP_ENABLED", off);
      expect(backupEnabled()).toBe(false);
    }
    vi.stubEnv("BACKUP_ENABLED", "true");
    expect(backupEnabled()).toBe(true);
  });

  it("runs no dump at boot when BACKUP_ENABLED=false", async () => {
    vi.stubEnv("BACKUP_ENABLED", "false");
    scheduleDailyBackup();
    await new Promise((r) => setTimeout(r, 20));
    expect(dumpReads()).toHaveLength(0);
    expect(store.startBackupRun).not.toHaveBeenCalled();
    expect(store.hasSuccessfulBackupToday).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("BACKUP_ENABLED=false"));
  });

  it("does not retry a backup that already ran today", async () => {
    store.hasBackupAttemptToday.mockResolvedValue(true);
    scheduleDailyBackup();
    await new Promise((r) => setTimeout(r, 20));
    expect(dumpReads()).toHaveLength(0);
    expect(store.startBackupRun).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("a backup attempt already ran today"),
    );
  });

  it("still compensates a genuinely missed day", async () => {
    // The upload never answers, so the run reaches the dump instead of aborting on it.
    driveFiles.create.mockImplementation(() => new Promise(() => {}));
    scheduleDailyBackup();
    await new Promise((r) => setTimeout(r, 60));
    expect(store.hasBackupAttemptToday).toHaveBeenCalled();
    expect(store.startBackupRun).toHaveBeenCalled();
    expect(dumpReads().length).toBeGreaterThan(0);
  });
});

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import type { VoucherQuery, VoucherScope } from "@madar/contracts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as RouterApi from "../routers/RouterApi.ts";
import * as RouterFtp from "../routers/RouterFtp.ts";
import * as RouterSftp from "../routers/RouterSftp.ts";
import { ftpFixture } from "../routers/ftpFixture.ts";
import { closedPort, sftpFixture } from "../routers/sftpFixture.ts";
import * as VoucherService from "./VoucherService.ts";
import * as VoucherSnapshotReader from "./VoucherSnapshotReader.ts";
import * as VoucherSnapshotSync from "./VoucherSnapshotSync.ts";
import * as VoucherStore from "./VoucherStore.ts";
import { writeRouterDatabase, type FixtureUser } from "./routerDatabaseFixture.ts";
import { routerFixture } from "./routerFixture.ts";

const FILE = "user-manager/sqldb";
const JOURNAL = "user-manager/sqldb-journal";

/** Shared by every simulated process: the database, the router session and the data folder. */
const base = VoucherStore.layer.pipe(
  Layer.provideMerge(RouterApi.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "madar-router-copy-test-" })),
  Layer.provideMerge(NodeServices.layer),
);
/** One Madar process: in-memory copy state starts empty, persisted state carries over. */
const madarProcess = VoucherService.layer.pipe(
  Layer.provideMerge(VoucherSnapshotSync.layer),
  Layer.provide(Layer.mergeAll(RouterFtp.layer, RouterSftp.layer, VoucherSnapshotReader.layer)),
);
const inProcess = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | VoucherService.VoucherService
    | VoucherSnapshotSync.VoucherSnapshotSync
    | VoucherStore.VoucherStore
  >,
) => Effect.provide(effect, madarProcess);

const harness = (options: Parameters<typeof sftpFixture>[1] = {}, users?: FixtureUser[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "madar-router-db-" });
    const source = path.join(directory, "sqldb");
    writeRouterDatabase(source, {
      profiles: [{ id: 10, name: "Day" }],
      users:
        users ??
        [1, 2, 3].map((id) => ({
          id,
          username: `voucher-${String(id).padStart(4, "0")}`,
          download: 200,
          upload: 100,
          uptime: 600,
          current: 100 + id,
          profileName: "Day",
          start: Date.parse("2026-11-24T08:00:00Z") / 1000,
          assignments: [
            {
              id: 100 + id,
              profileId: 10,
              activated: Date.parse("2026-11-24T08:00:00Z") / 1000,
              counters: [{ download: 200, upload: 100, uptime: 600 }],
            },
          ],
        })),
    });
    const files = new Map([[FILE, { data: NodeFS.readFileSync(source), mtime: 1_700_000_000 }]]);
    const ssh = yield* Effect.acquireDisposable(Effect.promise(() => sftpFixture(files, options)));
    const router = yield* Effect.acquireDisposable(Effect.promise(() => routerFixture(3)));
    router.ssh.port = String(ssh.port);
    const api = yield* RouterApi.RouterApi;
    yield* api.connect({ profile: router.profile, password: "fixture" }, "owner");
    const scope: VoucherScope = { router: router.profile, customer: "admin" };
    const config = yield* ServerConfig.ServerConfig;
    const copies = path.join(config.stateDir, "router-copies");
    return { files, ssh, router, scope, copies, fs };
  });
const query = (scope: VoucherScope): VoucherQuery => ({
  ...scope,
  search: "",
  status: "all",
  profile: "",
  sort: { field: "username", direction: "asc" },
  offset: 0,
  limit: 50,
});
const addUsedVoucher = (router: Awaited<ReturnType<typeof routerFixture>>, id: string) =>
  router.users.set(id, {
    ".id": id,
    customer: "admin",
    username: `added-${id.slice(1)}`,
    disabled: "false",
    "actual-profile": "Day",
    "download-used": "5000",
    "upload-used": "0",
    "uptime-used": "1h",
    "last-seen": "nov/24/2026 08:00:00",
    "active-sessions": "0",
  });

it.effect("copies on first connection, shows package usage, and never copies at startup", () =>
  Effect.gen(function* () {
    const { ssh, scope } = yield* harness();
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          failure: null,
          hostKey: ssh.hostKey,
          job: null,
        });
        const row = (yield* vouchers.list(query(scope))).items[0]!;
        expect(row.package).toMatchObject({ download: 200, upload: 100, uptime: 600 });
        // A Madar reset ends the package the copy described, even before the outcome is known.
        yield* vouchers.mutate(
          {
            ...scope,
            requestId: "reset-copy-000000001",
            action: { kind: "reset-counters", ids: [row.id], profile: "" },
          },
          "owner",
        );
        expect((yield* vouchers.list(query(scope))).items[0]!.package).toBeNull();
      }),
    );
    expect(ssh.connections()).toBe(1);
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        expect(yield* snapshots.status(scope)).toMatchObject({ job: null, scheduledAt: null });
      }),
    );
    expect(ssh.connections()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("combines triggers for a minute and keeps four hours between automatic copies", () =>
  Effect.gen(function* () {
    const { ssh, router, scope } = yield* harness();
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        yield* snapshots.settled(scope);
        router.users.get("*1")!["actual-profile"] = "Week";
        yield* vouchers.sync(scope, "owner");
        const { scheduledAt } = yield* snapshots.status(scope);
        expect(scheduledAt).not.toBeNull();
        router.users.get("*2")!["actual-profile"] = "Week";
        yield* vouchers.sync(scope, "owner");
        expect((yield* snapshots.status(scope)).scheduledAt).toBe(scheduledAt);
        yield* TestClock.adjust("1 minute");
        yield* snapshots.settled(scope);
        // The first copy counts as automatic, so the cooldown holds this one back.
        expect(ssh.connections()).toBe(1);
        yield* TestClock.adjust("4 hours");
        router.users.get("*2")!["actual-profile"] = "Day";
        yield* vouchers.sync(scope, "owner");
        yield* TestClock.adjust("1 minute");
        // The file did not change, so only its size, time and header were read.
        const unchanged = yield* snapshots.settled(scope);
        expect(unchanged).toMatchObject({ outcome: "unchanged" });
        expect(ssh.connections()).toBe(2);
        // Connections shows the same confirmed copy time as the voucher list.
        expect((yield* snapshots.status({ router: scope.router })).capturedAt).toBe(
          unchanged.capturedAt,
        );
      }),
    );
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        addUsedVoucher(router, "*9");
        yield* vouchers.sync(scope, "owner");
        yield* TestClock.adjust("1 minute");
        yield* snapshots.settled(scope);
        // The cooldown survives the restart.
        expect(ssh.connections()).toBe(2);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("copies an unchanged file again for used vouchers the last copy did not see", () =>
  Effect.gen(function* () {
    const { router, scope } = yield* harness();
    const third = router.users.get("*3")!;
    router.users.delete("*3");
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        yield* snapshots.settled(scope);
        yield* TestClock.adjust("4 hours");
        router.users.set("*3", third);
        yield* vouchers.sync(scope, "owner");
        yield* TestClock.adjust("1 minute");
        expect(yield* snapshots.settled(scope)).toMatchObject({ outcome: "accepted" });
        const rows = (yield* vouchers.list(query(scope))).items;
        expect(rows.find((row) => row.id === "*3")?.package).toMatchObject({ download: 200 });
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

/** A commit by User Manager: the header's change counter goes up, size and mtime stay. */
const commit = (files: Map<string, { data: Buffer; mtime: number }>) => {
  const file = files.get(FILE)!;
  const data = Buffer.from(file.data);
  data.writeUInt32BE(data.readUInt32BE(24) + 1, 24);
  files.set(FILE, { ...file, data });
};

/** Vouchers renewed once: their package usage comes from the copy, not the live counters. */
const renewed = [1, 2, 3].map((id) => ({
  id,
  username: `voucher-${String(id).padStart(4, "0")}`,
  download: 200,
  upload: 100,
  uptime: 600,
  current: 100 + id,
  profileName: "Day",
  start: Date.parse("2026-11-24T08:00:00Z") / 1000,
  assignments: [
    {
      id: 100 + id,
      profileId: 10,
      activated: Date.parse("2026-11-24T08:00:00Z") / 1000,
      counters: [{ download: 150, upload: 50, uptime: 300 }],
    },
    {
      id: 90 + id,
      profileId: 10,
      activated: Date.parse("2026-11-20T08:00:00Z") / 1000,
      counters: [{ download: 50, upload: 50, uptime: 300 }],
    },
  ],
}));

it.effect("accepts a copy taken while User Manager wrote, and marks it busy", () =>
  Effect.gen(function* () {
    const holder: { files?: Map<string, { data: Buffer; mtime: number }> } = {};
    let writes = 0;
    const { files, ssh, scope, copies, fs } = yield* harness(
      {
        // The download's end-of-file read happens after its data arrived: a commit lands mid-copy.
        onRead: (_, offset) => {
          if (offset > 0 && writes-- > 0) commit(holder.files!);
        },
      },
      renewed,
    );
    holder.files = files;
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        // Nothing wrote during the first copy: it is exact.
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          capturedBusy: false,
        });
        // A commit during the download: only the change counter tells.
        writes = 1;
        yield* snapshots.start(scope, "owner");
        const busy = yield* snapshots.settled(scope);
        expect(busy).toMatchObject({ outcome: "accepted", capturedBusy: true, failure: null });
        const row = (yield* vouchers.list(query(scope))).items[0]!;
        expect(row.package).toMatchObject({ download: 150, capturedBusy: true });
        expect(row.package!.capturedAt).toBe(busy.capturedAt);
        // A journal means a transaction is open: the copy still runs, as a busy one.
        files.set(JOURNAL, { data: Buffer.alloc(512), mtime: 1 });
        yield* snapshots.start(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          capturedBusy: true,
        });
        files.delete(JOURNAL);
        yield* snapshots.start(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({ capturedBusy: false });
        expect(yield* fs.readDirectory(copies)).toEqual([]);
        expect(ssh.connections()).toBe(4);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("skips an automatic copy only while the change counter is unchanged", () =>
  Effect.gen(function* () {
    const { files, ssh, router, scope } = yield* harness();
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        // A profile change triggers a check without adding a voucher the copy has not seen.
        const automatic = Effect.fnUntraced(function* (profile: string) {
          yield* TestClock.adjust("4 hours");
          router.users.get("*1")!["actual-profile"] = profile;
          yield* vouchers.sync(scope, "owner");
          yield* TestClock.adjust("1 minute");
          return yield* snapshots.settled(scope);
        });
        yield* vouchers.sync(scope, "owner");
        yield* snapshots.settled(scope);
        expect(yield* automatic("Week")).toMatchObject({ outcome: "unchanged" });
        // Same size and mtime, but User Manager committed since: the copy runs.
        commit(files);
        expect(yield* automatic("Day")).toMatchObject({ outcome: "accepted" });
        expect(ssh.connections()).toBe(3);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("retries a busy router's unreadable copy twice, then reports it busy", () =>
  Effect.gen(function* () {
    const { files, ssh, scope } = yield* harness();
    // A copy cut short while User Manager wrote: its pages end before the header says.
    const file = files.get(FILE)!;
    files.set(FILE, { ...file, data: file.data.subarray(0, file.data.length - 4096) });
    files.set(JOURNAL, { data: Buffer.alloc(512), mtime: 1 });
    yield* inProcess(
      Effect.gen(function* () {
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* snapshots.start(scope, "owner");
        for (const attempt of [1, 2]) {
          const waiting = yield* snapshots.settled(scope);
          expect(waiting, `attempt ${attempt}`).toMatchObject({
            outcome: "failed",
            failure: { stage: "read", reason: "busy" },
            paused: false,
          });
          expect(Date.parse(waiting.scheduledAt!) - Date.parse(waiting.checkedAt!)).toBe(45_000);
          yield* TestClock.adjust("45 seconds");
        }
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "failed",
          failure: { stage: "read", reason: "busy" },
          scheduledAt: null,
          paused: false,
        });
        expect(ssh.connections()).toBe(3);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("shows User Manager's not-set markers as no end, never as negative times", () =>
  Effect.gen(function* () {
    const { scope } = yield* harness({}, [
      {
        id: 1,
        username: "voucher-0001",
        download: 200,
        upload: 100,
        uptime: 600,
        current: 101,
        profileName: "Day",
        start: Date.parse("2026-11-24T08:00:00Z") / 1000,
        end: -2,
        limits: { transfer: -1, download: -1, upload: -1, uptime: -1 },
        assignments: [
          {
            id: 101,
            profileId: 10,
            activated: Date.parse("2026-11-24T08:00:00Z") / 1000,
            endTime: -2,
            added: -2,
            counters: [{ download: 200, upload: 100, uptime: 600 }],
          },
        ],
      },
    ]);
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        yield* snapshots.settled(scope);
        const row = (yield* vouchers.list(query(scope))).items[0]!;
        // Day lasts a day from the package start; the -2 end never reaches the calculation.
        expect(row.package).toMatchObject({
          startedAt: "2026-11-24 08:00:00",
          endsAt: "2026-11-25 08:00:00",
        });
        expect(row.remaining).toMatchObject({
          state: "ends",
          endsAt: "2026-11-25 08:00:00",
          basis: "only-package",
        });
        expect(row.remaining.amount).toBeGreaterThan(0);
        const store = yield* VoucherStore.VoucherStore;
        const history = yield* store.assignments({ ...scope, id: row.id });
        expect(history.items[0]).toMatchObject({ assignedAt: null, endsAt: null });
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("pauses automatic copies on a changed host key until the new key is trusted", () =>
  Effect.gen(function* () {
    const { files, router, scope } = yield* harness();
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        yield* snapshots.settled(scope);
        const replaced = yield* Effect.acquireDisposable(Effect.promise(() => sftpFixture(files)));
        router.ssh.port = String(replaced.port);
        yield* snapshots.start(scope, "owner");
        const refused = yield* snapshots.settled(scope);
        expect(refused).toMatchObject({
          failure: { stage: "connect", reason: "host-key" },
          paused: true,
          offeredHostKey: replaced.hostKey,
          scheduledAt: null,
        });
        expect(replaced.connections()).toBe(1);
        yield* TestClock.adjust("5 hours");
        addUsedVoucher(router, "*7");
        yield* vouchers.sync(scope, "owner");
        yield* TestClock.adjust("1 minute");
        yield* snapshots.settled(scope);
        expect(replaced.connections()).toBe(1);
        yield* snapshots.trust(scope, replaced.hostKey);
        yield* snapshots.start(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          paused: false,
          hostKey: replaced.hostKey,
        });
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("cancels a running copy, removes its file, and clears leftovers at startup", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    let reads = 0;
    const { scope, copies, fs } = yield* harness({
      // The header read answers; the download's first read never does.
      stallAfter: 1,
      onRead: () => {
        if (++reads === 2) Deferred.doneUnsafe(reading, Effect.void);
      },
    });
    const path = yield* Path.Path;
    yield* inProcess(
      Effect.gen(function* () {
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        expect((yield* snapshots.start(scope, "owner")).job).toMatchObject({ trigger: "manual" });
        // A second click returns the running copy instead of starting another.
        expect((yield* snapshots.start(scope, "owner")).job).toMatchObject({ trigger: "manual" });
        yield* Deferred.await(reading);
        expect((yield* snapshots.status(scope)).job).toMatchObject({ stage: "download" });
        yield* snapshots.cancel(scope);
        expect(yield* snapshots.settled(scope)).toMatchObject({
          job: null,
          outcome: "cancelled",
          scheduledAt: null,
        });
        expect(yield* fs.readDirectory(copies)).toEqual([]);
      }),
    );
    yield* fs.writeFileString(path.join(copies, "left-by-a-crash.sqlite"), "partial");
    yield* inProcess(Effect.void);
    expect(yield* fs.readDirectory(copies)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("backs off for a day when SSH is off, and the API keeps working", () =>
  Effect.gen(function* () {
    const { ssh, router, scope } = yield* harness();
    router.ssh.disabled = "true";
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        const off = yield* snapshots.settled(scope);
        expect(off).toMatchObject({ failure: { stage: "connect", reason: "ssh-off" } });
        expect(Date.parse(off.retryAt!) - Date.parse(off.checkedAt!)).toBe(24 * 3600 * 1000);
        router.ssh.disabled = "false";
        yield* TestClock.adjust("5 hours");
        addUsedVoucher(router, "*7");
        yield* vouchers.sync(scope, "owner");
        yield* TestClock.adjust("1 minute");
        yield* snapshots.settled(scope);
        expect(ssh.connections()).toBe(0);
        expect((yield* vouchers.list(query(scope))).total).toBe(4);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("restarts a stalled download from the first byte, never joining two file versions", () =>
  Effect.gen(function* () {
    const stalled = yield* Deferred.make<void>();
    const offsets: number[] = [];
    const options: Parameters<typeof sftpFixture>[1] = {
      // One header read, then three batches of reads answer 1 KiB each before the router stalls.
      maxRead: 1024,
      stallAfter: 1 + 3 * RouterSftp.READ_DEPTH,
      onRead: (_, offset) => {
        offsets.push(offset);
        if (offsets.length === 1 + 4 * RouterSftp.READ_DEPTH)
          Deferred.doneUnsafe(stalled, Effect.void);
      },
    };
    const { files, ssh, scope, copies, fs } = yield* harness(options);
    yield* inProcess(
      Effect.gen(function* () {
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* snapshots.start(scope, "owner");
        yield* Deferred.await(stalled);
        yield* TestClock.adjust(`${RouterSftp.SFTP_LIMITS.stallSeconds} seconds`);
        const failed = yield* snapshots.settled(scope);
        expect(failed).toMatchObject({ failure: { stage: "download", reason: "stalled" } });
        expect(yield* fs.readDirectory(copies)).toEqual([]);
        // User Manager commits before the retry: the bytes already read belong to another version.
        commit(files);
        options.stallAfter = Number.POSITIVE_INFINITY;
        offsets.length = 0;
        yield* TestClock.adjust("60 seconds");
        // No customer is known yet, so the router-wide state reports the copy.
        const retried = yield* snapshots.settled({ router: scope.router });
        expect(retried).toMatchObject({ outcome: "accepted", capturedBusy: false, failure: null });
        expect(offsets.some((offset) => offset > 0 && offset < 3 * 1024)).toBe(true);
        expect(yield* fs.readDirectory(copies)).toEqual([]);
        expect(ssh.connections()).toBe(2);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("retries a busy copy that skipped vouchers and keeps each one's last good value", () =>
  Effect.gen(function* () {
    const holder: { files?: Map<string, { data: Buffer; mtime: number }> } = {};
    let writes = 0;
    const { files, ssh, scope, fs } = yield* harness(
      {
        onRead: (_, offset) => {
          if (offset > 0 && writes-- > 0) commit(holder.files!);
        },
      },
      renewed,
    );
    holder.files = files;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "madar-router-db-" });
    /** A busy copy whose user row for one voucher names a package row it does not hold yet. */
    const serveTorn = (id: number) => {
      const filename = path.join(directory, `torn-${id}`);
      writeRouterDatabase(filename, {
        profiles: [{ id: 10, name: "Day" }],
        users: renewed.map((user) => (user.id === id ? { ...user, current: 999 } : user)),
      });
      files.set(FILE, { data: NodeFS.readFileSync(filename), mtime: 1_700_000_000 });
      writes = 1;
    };
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        const packages = Effect.fnUntraced(function* () {
          const rows = (yield* vouchers.list(query(scope))).items;
          return rows.map((row) => [row.username, row.package?.capturedAt ?? null]);
        });
        serveTorn(3);
        yield* vouchers.sync(scope, "owner");
        const first = yield* snapshots.settled(scope);
        expect(first).toMatchObject({
          outcome: "accepted",
          capturedBusy: true,
          result: {
            matched: 2,
            kept: 0,
            skipped: 1,
            reasons: [{ reason: "assignment-missing", count: 1 }],
          },
        });
        expect(first.scheduledAt).not.toBeNull();
        // The next copy reads voucher 3 but not voucher 1, which keeps the first copy's value.
        serveTorn(1);
        yield* TestClock.adjust("45 seconds");
        const second = yield* snapshots.settled(scope);
        expect(second).toMatchObject({
          outcome: "accepted",
          result: { matched: 2, kept: 1, keptSince: first.capturedAt, skipped: 0 },
        });
        expect(second.scheduledAt).not.toBeNull();
        expect(yield* packages()).toEqual([
          ["voucher-0001", first.capturedAt],
          ["voucher-0002", second.capturedAt],
          ["voucher-0003", second.capturedAt],
        ]);
        // The third attempt is the last one, whatever it skips.
        serveTorn(2);
        yield* TestClock.adjust("45 seconds");
        const third = yield* snapshots.settled(scope);
        expect(third).toMatchObject({
          outcome: "accepted",
          scheduledAt: null,
          result: { matched: 2, kept: 1, keptSince: second.capturedAt, skipped: 0 },
        });
        expect(yield* packages()).toEqual([
          ["voucher-0001", third.capturedAt],
          ["voucher-0002", second.capturedAt],
          ["voucher-0003", third.capturedAt],
        ]);
        expect(ssh.connections()).toBe(3);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("reads online vouchers whose package counters ran ahead of their user rows", () =>
  Effect.gen(function* () {
    const start = Date.parse("2026-11-24T08:00:00Z") / 1000;
    // A live copy read each user row a few minutes before the counter rows of its sessions.
    const online = (id: number, counters: number, previous?: number) => ({
      id,
      username: `voucher-${String(id).padStart(4, "0")}`,
      download: 200,
      upload: 100,
      uptime: 600,
      current: 100 + id,
      profileName: "Day",
      start,
      assignments: [
        {
          id: 100 + id,
          profileId: 10,
          activated: start,
          counters: [{ download: counters, upload: 100, uptime: 660 }],
        },
        ...(previous === undefined
          ? []
          : [
              {
                id: 90 + id,
                profileId: 10,
                activated: start - 4 * 86_400,
                counters: [{ download: previous, upload: 0, uptime: 0 }],
              },
            ]),
      ],
    });
    const { router, scope } = yield* harness({}, [
      online(1, 260),
      online(2, 180, 50),
      online(3, 260),
    ]);
    // Madar saw voucher 3 unused, so its own baseline counts that package exactly.
    Object.assign(router.users.get("*3")!, {
      "download-used": "0",
      "upload-used": "0",
      "uptime-used": "0s",
      "last-seen": "never",
    });
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          result: { matched: 3, kept: 0, skipped: 0, reasons: [] },
        });
        const rows = new Map(
          (yield* vouchers.list(query(scope))).items.map((row) => [row.id, row]),
        );
        // Its only package: counted from the live counters, as once it is offline.
        expect(rows.get("*1")!.remaining).toMatchObject({ basis: "only-package" });
        // A renewed voucher keeps the fresher package counters.
        expect(rows.get("*2")!.remaining).toMatchObject({ basis: "router-database" });
        expect(rows.get("*2")!.package).toMatchObject({ download: 180, uptime: 660 });
        // A copy never replaces a baseline Madar recorded itself.
        expect(rows.get("*3")!.remaining.basis).toBe("new");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("copies over FTP first and falls back to SFTP when FTP is off or fails", () =>
  Effect.gen(function* () {
    const { files, ssh, router, scope, copies, fs } = yield* harness();
    const ftp = yield* Effect.acquireDisposable(Effect.promise(() => ftpFixture(files)));
    // Drops the data connection after 4 KiB: the partial copy must not block the SFTP one.
    const cut = yield* Effect.acquireDisposable(
      Effect.promise(() => ftpFixture(files, { cutAfter: 4096 })),
    );
    router.ftp.disabled = "false";
    router.ftp.port = String(ftp.port);
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          transport: "ftp",
          ftpFallback: null,
          hostKey: null,
        });
        expect(ssh.connections()).toBe(0);
        expect(ftp.retrievals()).toBeGreaterThan(0);
        expect((yield* vouchers.list(query(scope))).items[0]!.package).toMatchObject({
          download: 200,
        });
        router.ftp.port = String(cut.port);
        yield* snapshots.start(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          failure: null,
          transport: "sftp",
          ftpFallback: "failed",
        });
        expect(cut.retrievals()).toBeGreaterThan(0);
        expect(ssh.connections()).toBe(1);
        expect(yield* fs.readDirectory(copies)).toEqual([]);
        router.ftp.disabled = "true";
        yield* snapshots.start(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          transport: "sftp",
          ftpFallback: "off",
        });
        expect(ssh.connections()).toBe(2);
      }),
    );
    // The last copy's route survives a restart, for the hint in Connections.
    const restarted = yield* inProcess(
      Effect.flatMap(VoucherSnapshotSync.VoucherSnapshotSync, (snapshots) =>
        snapshots.status({ router: scope.router }),
      ),
    );
    expect(restarted).toMatchObject({ transport: "sftp", ftpFallback: "off" });
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect(
  "reports FTP off when nothing accepts it, and trusts no other route for a missing file",
  () =>
    Effect.gen(function* () {
      const { ssh, router, scope } = yield* harness();
      const empty = yield* Effect.acquireDisposable(Effect.promise(() => ftpFixture(new Map())));
      // An SQLite-sized file that is not one: SFTP would serve the same bytes.
      const garbage = yield* Effect.acquireDisposable(
        Effect.promise(() =>
          ftpFixture(new Map([[FILE, { data: Buffer.alloc(4096, 7), mtime: 1_700_000_000 }]])),
        ),
      );
      router.ftp.disabled = "false";
      // The service list says FTP is on, but its port refuses connections.
      router.ftp.port = String(yield* Effect.promise(closedPort));
      yield* inProcess(
        Effect.gen(function* () {
          const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
          yield* snapshots.start(scope, "owner");
          expect(yield* snapshots.settled(scope)).toMatchObject({
            outcome: "accepted",
            transport: "sftp",
            ftpFallback: "off",
          });
          expect(ssh.connections()).toBe(1);
          router.ftp.port = String(empty.port);
          yield* snapshots.start(scope, "owner");
          expect(yield* snapshots.settled(scope)).toMatchObject({
            failure: { stage: "check", reason: "not-found" },
          });
          router.ftp.port = String(garbage.port);
          yield* snapshots.start(scope, "owner");
          expect(yield* snapshots.settled(scope)).toMatchObject({
            failure: { stage: "check", reason: "corrupt" },
          });
          expect(ssh.connections()).toBe(1);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("keeps a whole FTP download as a busy copy when the router hangs up before verify", () =>
  Effect.gen(function* () {
    const { files, ssh, router, scope, copies, fs } = yield* harness();
    // The header read, then the download: the control connection drops after the second.
    const ftp = yield* Effect.acquireDisposable(
      Effect.promise(() => ftpFixture(files, { hangUpAfter: 2 })),
    );
    router.ftp.disabled = "false";
    router.ftp.port = String(ftp.port);
    yield* inProcess(
      Effect.gen(function* () {
        const vouchers = yield* VoucherService.VoucherService;
        const snapshots = yield* VoucherSnapshotSync.VoucherSnapshotSync;
        yield* vouchers.sync(scope, "owner");
        expect(yield* snapshots.settled(scope)).toMatchObject({
          outcome: "accepted",
          failure: null,
          capturedBusy: true,
          transport: "ftp",
          ftpFallback: null,
        });
        expect(ftp.retrievals()).toBe(2);
        expect(ssh.connections()).toBe(0);
        expect((yield* vouchers.list(query(scope))).items[0]!.package).toMatchObject({
          download: 200,
        });
        expect(yield* fs.readDirectory(copies)).toEqual([]);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

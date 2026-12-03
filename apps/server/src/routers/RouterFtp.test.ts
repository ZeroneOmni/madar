import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RouterFtp from "./RouterFtp.ts";
import { ftpFixture } from "./ftpFixture.ts";
import { closedPort } from "./sftpFixture.ts";

const services = RouterFtp.layer.pipe(Layer.provideMerge(NodeServices.layer));
const input = (port: number, password = "fixture") => ({
  host: "127.0.0.1",
  port,
  username: "admin",
  password,
});
const FILE = "user-manager/sqldb";
const data = Buffer.from(Array.from({ length: 300_000 }, (_, index) => index % 251));
const served = () => new Map([[FILE, { data, mtime: 1_700_000_000 }]]);
const fixture = (options: Parameters<typeof ftpFixture>[1] = {}) =>
  Effect.acquireDisposable(Effect.promise(() => ftpFixture(served(), options)));

it.live("reads size, time and header, then streams the file with progress", () =>
  Effect.gen(function* () {
    const server = yield* fixture();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "madar-ftp-" });
    const ftp = yield* RouterFtp.RouterFtp;
    yield* Effect.gen(function* () {
      const session = yield* ftp.connect(input(server.port));
      expect(yield* session.stat(FILE)).toEqual({ size: data.length, mtime: 1_700_000_000 });
      expect(yield* session.stat("user-manager/sqldb-journal")).toBeNull();
      // The header read ends its transfer early; the next command still gets its own answer.
      expect(Buffer.from(yield* session.head(FILE, 100))).toEqual(data.subarray(0, 100));
      expect(Buffer.from(yield* session.head(FILE, 100))).toEqual(data.subarray(0, 100));
      const progress: number[] = [];
      const destination = path.join(directory, "copy");
      const received = yield* session.download(FILE, destination, {
        bytesPerSecond: null,
        onProgress: (count, total) => Effect.sync(() => progress.push(count, total)),
      });
      expect(received).toBe(data.length);
      expect(progress.slice(-2)).toEqual([data.length, data.length]);
      expect(Buffer.from(yield* fs.readFile(destination))).toEqual(data);
      const missing = yield* session
        .download("user-manager/missing", path.join(directory, "missing"), {
          bytesPerSecond: null,
          onProgress: () => Effect.void,
        })
        .pipe(Effect.flip);
      expect(missing.reason).toBe("not-found");
    }).pipe(Effect.scoped);
    expect(server.connections()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("stays in step after a header read the server answers with 426 and then 226", () =>
  Effect.gen(function* () {
    const server = yield* fixture({
      holdOpen: true,
      abortReplies: ["426 Connection closed; transfer aborted", "226 Abort successful"],
    });
    const ftp = yield* RouterFtp.RouterFtp;
    yield* Effect.gen(function* () {
      const session = yield* ftp.connect(input(server.port));
      expect(Buffer.from(yield* session.head(FILE, 100))).toEqual(data.subarray(0, 100));
      expect(Buffer.from(yield* session.head(FILE, 100))).toEqual(data.subarray(0, 100));
      expect(yield* session.stat(FILE)).toEqual({ size: data.length, mtime: 1_700_000_000 });
    }).pipe(Effect.scoped);
    expect(server.retrievals()).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("tells a closed FTP port, a rejected login and a refused passive mode apart", () =>
  Effect.gen(function* () {
    const ftp = yield* RouterFtp.RouterFtp;
    const connect = (port: number, password?: string) =>
      Effect.scoped(ftp.connect(input(port, password))).pipe(Effect.flip);
    expect((yield* connect(yield* Effect.promise(closedPort))).reason).toBe("off");
    const server = yield* fixture({ passive: false });
    expect((yield* connect(server.port, "wrong")).reason).toBe("authentication");
    const header = yield* Effect.scoped(
      Effect.flatMap(ftp.connect(input(server.port)), (session) => session.head(FILE, 100)),
    ).pipe(Effect.flip);
    expect(header.reason).toBe("unsupported");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("refuses a line break in a command and a passive port that cannot exist", () =>
  Effect.gen(function* () {
    const ftp = yield* RouterFtp.RouterFtp;
    const plain = yield* fixture();
    // U+010A becomes a line feed once encoded as Latin-1.
    for (const password of ["fixture\r\nDELE x", "fixtureĊDELE x"]) {
      const login = yield* Effect.scoped(ftp.connect(input(plain.port, password))).pipe(
        Effect.flip,
      );
      expect(login.reason).toBe("unsupported");
    }
    const server = yield* fixture({ passiveReply: "227 Entering Passive Mode (10,0,0,1,999,1)" });
    const header = yield* Effect.scoped(
      Effect.flatMap(ftp.connect(input(server.port)), (session) => session.head(FILE, 100)),
    ).pipe(Effect.flip);
    expect(header.reason).toBe("unsupported");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("fails a transfer the router cut short instead of keeping a partial file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "madar-ftp-" });
    const ftp = yield* RouterFtp.RouterFtp;
    // A dropped data connection, and a completion reply after fewer bytes than SIZE promised.
    for (const [index, options] of [{ cutAfter: 4096 }, { sizeSurplus: 1 }].entries()) {
      const server = yield* fixture(options);
      const cut = yield* Effect.scoped(
        Effect.flatMap(ftp.connect(input(server.port)), (session) =>
          session.download(FILE, path.join(directory, `copy-${index}`), {
            bytesPerSecond: null,
            onProgress: () => Effect.void,
          }),
        ),
      ).pipe(Effect.flip);
      expect(cut.reason).toBe("network");
    }
  }).pipe(Effect.scoped, Effect.provide(services)),
);

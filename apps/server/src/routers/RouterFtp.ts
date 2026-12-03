// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { SFTP_LIMITS, type DownloadOptions, type RemoteFile } from "./RouterSftp.ts";

/**
 * Any of these sends a copy to SFTP instead. "off": nothing listens on the FTP port.
 * "unsupported": the server refused a command Madar needs, such as SIZE or PASV.
 */
export class RouterFtpError extends Schema.TaggedError<RouterFtpError>()("RouterFtpError", {
  reason: Schema.Literals([
    "off",
    "network",
    "timeout",
    "authentication",
    "permission",
    "not-found",
    "unsupported",
    "too-large",
    "stalled",
    "storage",
  ]),
}) {}

export interface FtpSession {
  readonly stat: (path: string) => Effect.Effect<RemoteFile | null, RouterFtpError>;
  readonly head: (path: string, length: number) => Effect.Effect<Uint8Array, RouterFtpError>;
  readonly download: (
    path: string,
    destination: string,
    options: Omit<DownloadOptions, "resumeFrom">,
  ) => Effect.Effect<number, RouterFtpError>;
}

export class RouterFtp extends Context.Service<
  RouterFtp,
  {
    /** Logs in over plain FTP in binary mode; closing the scope closes the socket. */
    readonly connect: (input: {
      readonly host: string;
      readonly port: number;
      readonly username: string;
      readonly password: string;
    }) => Effect.Effect<FtpSession, RouterFtpError, Scope.Scope>;
  }
>()("madar/routers/RouterFtp") {}

interface Reply {
  readonly code: number;
  readonly text: string;
}
const failure = (reason: RouterFtpError["reason"]) => new RouterFtpError({ reason });
const within =
  (seconds: number, reason: RouterFtpError["reason"]) =>
  <A>(effect: Effect.Effect<A, RouterFtpError>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: `${seconds} seconds`,
        orElse: () => Effect.fail(failure(reason)),
      }),
    );
const withinStall = within(SFTP_LIMITS.stallSeconds, "stalled");
const withinConnect = within(SFTP_LIMITS.connectSeconds, "timeout");
/** A command the server does not implement or rejects as unknown. */
const unsupported = (code: number) => code === 500 || code === 502 || code === 504;
/** Replies that end or abort a transfer (RFC 959 4.2); NOOP never answers with one. */
const endsTransfer = (code: number) =>
  [225, 226, 250, 425, 426, 450, 451, 452, 550, 551, 552].includes(code);
/**
 * Waits until `next` has a result, asking again each time a socket event calls the listener.
 * Resuming may run the fiber on, so the listener is cleared before it resumes.
 */
const waiting = <A>(
  listen: (listener: (() => void) | null) => void,
  next: () => Effect.Effect<A, RouterFtpError> | null,
) =>
  Effect.callback<A, RouterFtpError>((resume) => {
    const ready = next();
    if (ready) return resume(ready);
    const listener = () => {
      const result = next();
      if (!result) return;
      listen(null);
      resume(result);
    };
    listen(listener);
    return Effect.sync(() => listen(null));
  });

/**
 * Splits the control connection into replies. A multi-line reply starts "123-" and ends at a
 * line starting "123 " with the same code.
 */
function replies(socket: NodeNet.Socket) {
  const queue: Reply[] = [];
  let buffer = "";
  let open: { code: number; lines: string[] } | null = null;
  let closed = false;
  let wake: (() => void) | null = null;
  socket.setEncoding("latin1");
  socket.on("data", (data: string) => {
    buffer += data;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (open) {
        open.lines.push(line);
        if (match && Number(match[1]) === open.code && match[2] !== "-") {
          queue.push({ code: open.code, text: open.lines.join("\n") });
          open = null;
        }
      } else if (match && match[2] === "-") open = { code: Number(match[1]), lines: [match[3]!] };
      else if (match) queue.push({ code: Number(match[1]), text: match[3]! });
    }
    wake?.();
  });
  const end = () => {
    closed = true;
    wake?.();
  };
  socket.on("close", end);
  socket.on("error", end);
  // One reply per call, each awaited before the next command: tracing each would only repeat
  // the operation's own span.
  return waiting(
    (set) => (wake = set),
    () => {
      const reply = queue.shift();
      if (reply) return Effect.succeed(reply);
      return closed ? Effect.fail(failure("network")) : null;
    },
  );
}

/** Chunks of a data connection, null at its end. Reading pauses the socket until asked again. */
function chunks(socket: NodeNet.Socket) {
  const pending: Buffer[] = [];
  let ended = false;
  let failed = false;
  let wake: (() => void) | null = null;
  socket.on("data", (data: Buffer) => {
    pending.push(data);
    socket.pause();
    wake?.();
  });
  socket.on("end", () => {
    ended = true;
    wake?.();
  });
  socket.on("error", () => {
    failed = true;
    wake?.();
  });
  socket.on("close", () => {
    ended = true;
    wake?.();
  });
  return waiting(
    (set) => (wake = set),
    () => {
      if (pending.length > 0) {
        const chunk = Buffer.concat(pending.splice(0));
        socket.resume();
        return Effect.succeed(chunk);
      }
      if (failed) return Effect.fail(failure("network"));
      return ended ? Effect.succeed(null) : null;
    },
  ).pipe(withinStall);
}

/** Opens a socket, failing on refusal or after the connect limit. */
const open = (host: string, port: number, refused: RouterFtpError["reason"]) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Socket, RouterFtpError>((resume) => {
      const socket = NodeNet.connect({ host, port });
      const onError = (error: Error & { code?: string }) =>
        resume(Effect.fail(failure(error.code === "ECONNREFUSED" ? refused : "network")));
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        // Later errors surface through the readers; this keeps them from being unhandled.
        socket.on("error", () => {});
        resume(Effect.succeed(socket));
      });
      return Effect.sync(() => socket.destroy());
    }).pipe(withinConnect),
    (socket) => Effect.sync(() => socket.destroy()),
  );

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const connect = Effect.fn("RouterFtp.connect")(function* (input: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly password: string;
  }) {
    const control = yield* open(input.host, input.port, "off");
    const reply = replies(control);
    const send = (command: string) =>
      // Latin-1 keeps only each character's low byte, so U+010A would end the line too.
      /[\r\n]/.test(Buffer.from(command, "latin1").toString("latin1"))
        ? Effect.fail(failure("unsupported"))
        : Effect.sync(() => control.write(`${command}\r\n`, "latin1")).pipe(Effect.andThen(reply));
    yield* Effect.addFinalizer(() => Effect.sync(() => control.end("QUIT\r\n", "latin1")));
    yield* Effect.gen(function* () {
      const greeting = yield* reply;
      if (greeting.code !== 220) return yield* failure("off");
      let login = yield* send(`USER ${input.username}`);
      if (login.code === 331) login = yield* send(`PASS ${input.password}`);
      if (login.code !== 230) return yield* failure("authentication");
      if ((yield* send("TYPE I")).code !== 200) return yield* failure("unsupported");
    }).pipe(withinConnect);
    const command = (line: string) => send(line).pipe(withinStall);

    /** Opens a passive data connection and starts sending `path` over it. */
    const retrieve = Effect.fnUntraced(function* (path: string) {
      const passive = yield* command("PASV");
      const octets = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(passive.text);
      const [high, low] = [Number(octets?.[5]), Number(octets?.[6])];
      // An out-of-range port would make the socket throw instead of failing.
      if (passive.code !== 227 || !(high <= 255 && low <= 255 && high + low > 0))
        return yield* failure("unsupported");
      // The address in the reply may be the router's private one behind NAT; the port is enough.
      const data = yield* open(control.remoteAddress ?? input.host, high * 256 + low, "network");
      const take = chunks(data);
      const started = yield* command(`RETR ${path}`);
      if (started.code === 550) return yield* failure("not-found");
      if (started.code === 530 || started.code === 532) return yield* failure("permission");
      if (started.code !== 150 && started.code !== 125) return yield* failure("network");
      return { data, take };
    });

    const stat = Effect.fn("RouterFtp.stat")(function* (path: string) {
      const size = yield* command(`SIZE ${path}`);
      if (size.code === 550) return null;
      if (unsupported(size.code)) return yield* failure("unsupported");
      if (size.code !== 213 || !/^\d+$/.test(size.text.trim())) return yield* failure("network");
      // Optional: without it, the header's change counter still tells versions apart.
      const time = yield* command(`MDTM ${path}`);
      const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(time.text.trim());
      const mtime =
        time.code === 213 && parts
          ? Date.UTC(
              Number(parts[1]),
              Number(parts[2]) - 1,
              Number(parts[3]),
              Number(parts[4]),
              Number(parts[5]),
              Number(parts[6]),
            ) / 1000
          : 0;
      return { size: Number(size.text.trim()), mtime } satisfies RemoteFile;
    });

    const head = Effect.fn("RouterFtp.head")(function* (path: string, length: number) {
      const { data, take } = yield* retrieve(path);
      const parts: Buffer[] = [];
      let filled = 0;
      while (filled < length) {
        const chunk = yield* take;
        if (chunk === null) break;
        parts.push(chunk);
        filled += chunk.length;
      }
      data.destroy();
      // An early close ends the RETR with 226, 426, or 426 then 226, depending on the server and
      // on whether the file had already been sent. After the first, draining up to the NOOP's
      // own answer keeps the next command from reading a stale reply.
      yield* Effect.gen(function* () {
        yield* reply;
        let next = yield* send("NOOP");
        while (endsTransfer(next.code)) next = yield* reply;
      }).pipe(withinConnect);
      return new Uint8Array(Buffer.concat(parts).subarray(0, length));
    }, Effect.scoped);

    const download = Effect.fn("RouterFtp.download")(function* (
      path: string,
      destination: string,
      options: Omit<DownloadOptions, "resumeFrom">,
    ) {
      const info = yield* stat(path);
      if (!info) return yield* failure("not-found");
      if (info.size > SFTP_LIMITS.maxBytes) return yield* failure("too-large");
      const file = yield* fs
        .open(destination, { flag: "wx" })
        .pipe(Effect.mapError(() => failure("storage")));
      const { take } = yield* retrieve(path);
      const started = yield* Clock.currentTimeMillis;
      let received = 0;
      while (true) {
        const chunk = yield* take;
        if (chunk === null) break;
        received += chunk.length;
        if (received > SFTP_LIMITS.maxBytes) return yield* failure("too-large");
        yield* file.writeAll(chunk).pipe(Effect.mapError(() => failure("storage")));
        yield* options.onProgress(received, Math.max(info.size, received));
        if (options.bytesPerSecond !== null) {
          const due = started + (received / options.bytesPerSecond) * 1000;
          const ahead = due - (yield* Clock.currentTimeMillis);
          // Paused a second at a time: TCP holds the rest at the router meanwhile.
          if (ahead >= 1000) yield* Effect.sleep(`${Math.ceil(ahead)} millis`);
        }
      }
      // Only the server's completion reply tells a whole file from a dropped connection.
      const done = yield* reply.pipe(withinStall);
      if ((done.code !== 226 && done.code !== 250) || received < info.size)
        return yield* failure("network");
      return received;
    }, Effect.scoped);

    return { stat, head, download } satisfies FtpSession;
  });

  return RouterFtp.of({ connect });
});

export const layer = Layer.effect(RouterFtp, make);

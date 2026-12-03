// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";
import * as DateTime from "effect/DateTime";

/** An in-process passive-mode FTP server that serves in-memory files read-only, like RouterOS. */
export async function ftpFixture(
  files: Map<string, { data: Buffer; mtime: number }>,
  options: {
    /** Refuses PASV, as a server whose passive mode is blocked or missing. */
    passive?: boolean;
    /** Answers PASV with this reply instead of a working port. */
    passiveReply?: string;
    /** Answers SIZE with this many more bytes than the file has. */
    sizeSurplus?: number;
    /** Sends only this many bytes of each file, then drops the data connection. */
    cutAfter?: number;
    /** Leaves each data connection open after the file, so every transfer ends by the client. */
    holdOpen?: boolean;
    /** Replies to a transfer the client ended early; some servers send 426 and then 226. */
    abortReplies?: readonly string[];
    /** Drops the control connection once this many transfers have ended. */
    hangUpAfter?: number;
    onRetrieve?: (path: string) => void;
  } = {},
) {
  const clients = new Set<NodeNet.Socket>();
  const listeners = new Set<NodeNet.Server>();
  let opened = 0;
  let retrieved = 0;
  let ended = 0;
  const server = NodeNet.createServer((socket) => {
    opened++;
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("latin1");
    const send = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    let user = "";
    let loggedIn = false;
    let data: Promise<NodeNet.Socket> | null = null;
    let buffer = "";
    send("220 Madar fixture FTP server ready");
    const handle = (line: string) => {
      const space = line.indexOf(" ");
      const verb = (space < 0 ? line : line.slice(0, space)).toUpperCase();
      const argument = space < 0 ? "" : line.slice(space + 1);
      if (verb === "USER") {
        user = argument;
        return send("331 Password required");
      }
      if (verb === "PASS") {
        loggedIn = user === "admin" && argument === "fixture";
        return send(loggedIn ? "230 Logged in" : "530 Login incorrect");
      }
      if (verb === "QUIT") return socket.end("221 Bye\r\n");
      if (!loggedIn) return send("530 Not logged in");
      if (verb === "TYPE") return send("200 Type set");
      if (verb === "NOOP") return send("200 OK");
      if (verb === "SIZE" || verb === "MDTM") {
        const file = files.get(argument);
        if (!file) return send("550 No such file");
        if (verb === "SIZE") return send(`213 ${file.data.length + (options.sizeSurplus ?? 0)}`);
        const time = DateTime.formatIso(DateTime.makeUnsafe(file.mtime * 1000))
          .replace(/\D/g, "")
          .slice(0, 14);
        return send(`213 ${time}`);
      }
      if (verb === "PASV") {
        if (options.passive === false) return send("502 Command not implemented");
        if (options.passiveReply) return send(options.passiveReply);
        const listener = NodeNet.createServer();
        listeners.add(listener);
        data = new Promise((resolve) =>
          listener.once("connection", (connection) => {
            connection.on("error", () => {});
            listener.close();
            listeners.delete(listener);
            resolve(connection);
          }),
        );
        listener.listen(0, "127.0.0.1", () => {
          const address = listener.address() as NodeNet.AddressInfo;
          // A private address, as a router behind NAT reports it; clients must ignore it.
          send(`227 Entering Passive Mode (10,0,0,1,${address.port >> 8},${address.port & 255})`);
        });
        return;
      }
      if (verb === "RETR") {
        const file = files.get(argument);
        if (!file) return send("550 No such file");
        if (!data) return send("425 Use PASV first");
        const pending = data;
        data = null;
        retrieved++;
        options.onRetrieve?.(argument);
        send("150 Opening BINARY mode data connection");
        void pending.then((connection) => {
          let finished = false;
          connection.on("finish", () => {
            finished = true;
          });
          connection.on("close", () => {
            if (finished) send("226 Transfer complete");
            else for (const line of options.abortReplies ?? ["426 Connection closed"]) send(line);
            if (++ended === options.hangUpAfter) socket.destroy();
          });
          if (options.cutAfter !== undefined) {
            connection.write(file.data.subarray(0, options.cutAfter), () => connection.destroy());
          } else if (options.holdOpen) connection.write(file.data);
          else connection.end(file.data);
        });
        return;
      }
      send("502 Command not implemented");
    };
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        handle(line);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing FTP fixture address");
  return {
    port: address.port,
    /** Control connections accepted so far. */
    connections: () => opened,
    /** RETR commands that started a transfer. */
    retrievals: () => retrieved,
    async [Symbol.asyncDispose]() {
      for (const client of clients) client.destroy();
      for (const listener of listeners) listener.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

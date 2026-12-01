import net from "node:net";

/**
 * Minimal unauthenticated SOCKS5 server for tests.
 * mode: "relay" (default) forwards bytes; "eof-after-data" closes cleanly after the first client payload;
 * "reset-after-data" resets the TCP connection after the first client payload.
 */
export function startSocks5({ mode = "relay", port = 0, hostMap = {}, dieAfterFirstTunnel = false } = {}) {
  const conns = new Set();
  const track = socket => {
    conns.add(socket);
    socket.on("close", () => conns.delete(socket));
    socket.on("error", () => {});
  };
  const server = net.createServer(client => {
    track(client);
    let stage = 0;
    let buf = Buffer.alloc(0);
    client.on("data", chunk => {
      if (stage === 2) return;
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
        client.write(Buffer.from([5, 0]));
        buf = buf.subarray(2 + buf[1]);
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3];
        let host;
        let offset;
        if (atyp === 1) {
          host = [...buf.subarray(4, 8)].join(".");
          offset = 8;
        } else if (atyp === 3) {
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString();
          offset = 5 + len;
        } else {
          client.destroy();
          return;
        }
        if (buf.length < offset + 2) return;
        host = hostMap[host] ?? host;
        const targetPort = buf.readUInt16BE(offset);
        stage = 2;
        client.removeAllListeners("data");
        if (mode !== "relay") {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.once("data", () => {
            if (mode === "reset-after-data") client.resetAndDestroy();
            else client.destroy();
            if (dieAfterFirstTunnel) {
              for (const socket of conns) socket.destroy();
              server.close();
            }
          });
          return;
        }
        client.pause();
        const upstream = net.connect(targetPort, host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        });
        track(upstream);
        upstream.on("error", () => {
          try {
            client.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          } catch {
            // ignore
          }
          client.destroy();
        });
        client.on("error", () => upstream.destroy());
      }
    });
  });
  return new Promise(resolve => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        url: `socks5://127.0.0.1:${server.address().port}`,
        killConnections() {
          for (const socket of conns) socket.destroy();
        },
        close() {
          for (const socket of conns) socket.destroy();
          return new Promise(done => server.close(() => done()));
        },
      });
    });
  });
}

export function closedPort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export function connectThroughBridge(bridgePort, authority, payload, { timeoutMs = 4000 } = {}) {
  return new Promise(resolve => {
    const socket = net.connect(bridgePort, "127.0.0.1");
    const chunks = [];
    let established = false;
    let sentPayload = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ established, response: Buffer.concat(chunks).toString("latin1") });
      socket.destroy();
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on("error", finish);
    socket.on("close", finish);
    socket.on("data", chunk => {
      chunks.push(chunk);
      if (!established) {
        const text = Buffer.concat(chunks).toString("latin1");
        if (!text.includes("\r\n\r\n")) return;
        if (/^HTTP\/1\.1 200/.test(text)) {
          established = true;
          if (payload) {
            sentPayload = true;
            socket.write(payload);
          } else {
            socket.end();
          }
        } else {
          socket.end();
        }
      } else if (sentPayload) {
        socket.end();
      }
    });
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

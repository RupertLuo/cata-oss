import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  dispatchMockProductAccountControl,
  startMockProductAccountControlServer,
} from "./mock-product-account-control.mjs";

test("development controller accepts only fixed transition names", async () => {
  const transitions = [];
  const transition = async (state) => { transitions.push(state); };
  await dispatchMockProductAccountControl(
    JSON.stringify({ token: "driver-only", state: "activeA" }),
    "driver-only",
    transition,
  );
  assert.deepEqual(transitions, ["activeA"]);
  await assert.rejects(dispatchMockProductAccountControl(
    JSON.stringify({ token: "driver-only", state: "active", accountId: "forged" }),
    "driver-only",
    transition,
  ), /invalid/u);
  await assert.rejects(dispatchMockProductAccountControl(
    JSON.stringify({ token: "foreign", state: "activeB" }),
    "driver-only",
    transition,
  ), /invalid/u);
  assert.deepEqual(transitions, ["activeA"]);
});

test("controller lifecycle and protocol can be tested without opening a loopback socket", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-mock-control-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let acceptConnection;
  const fakeServer = new FakeServer();
  const controller = await startMockProductAccountControlServer({
    dataRoot: root,
    transition: async () => {},
    createServer(handler) {
      acceptConnection = handler;
      return fakeServer;
    },
  });
  const descriptor = JSON.parse(await readFile(controller.descriptorPath, "utf8"));
  assert.deepEqual(Object.keys(descriptor).sort(), ["address", "port", "schemaVersion", "token"]);
  assert.equal(descriptor.address, "127.0.0.1");
  assert.equal(descriptor.port, 32123);

  const socket = new FakeSocket();
  acceptConnection(socket);
  socket.emit("data", `${JSON.stringify({ token: descriptor.token, state: "signedOut" })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.response, '{"ok":true}\n');

  await controller.stop();
  await controller.stop();
  assert.equal(fakeServer.closeCalls, 1);
});

class FakeServer extends EventEmitter {
  closeCalls = 0;
  listening = true;

  listen(_port, _host, callback) {
    callback();
  }

  address() {
    return { address: "127.0.0.1", family: "IPv4", port: 32123 };
  }

  close(callback) {
    this.closeCalls += 1;
    this.listening = false;
    callback();
  }
}

class FakeSocket extends EventEmitter {
  response = "";

  setEncoding() {}

  setTimeout() {}

  end(response) {
    this.response = response;
    this.emit("close");
  }

  destroy() {
    this.emit("close");
  }
}

import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  createScopedBrowserCommandDispatcher,
  createQccBrowserPartitionManager,
  isProductAccountAuthorityMutation,
  BROWSER_MACHINE_PARTITION,
  qccPartitionName,
  readQccBrowserAuthority,
} from "./qcc-browser-partitions.mjs";

const BOUNDS = { x: 0, y: 52, width: 800, height: 600 };
const A = authority("service-1", 3, "opaque_owner_a");
const B = authority("service-1", 4, "opaque_owner_b");

test("authority invalidation reclaims hosts while preserving each persistent partition", async () => {
  let current = A;
  const partitions = [];
  const hosts = [];
  let nextHandle = 0;
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => current,
    fromPartition: (partition) => {
      partitions.push(partition);
      return { partition };
    },
    createBrowserHost: ({ electronSession }) => {
      const host = fakeHost(electronSession.partition);
      hosts.push(host);
      return host;
    },
    createHandle: () => `opaque-handle-${String(++nextHandle).padStart(8, "0")}`,
  });

  const firstA = await manager.show(BOUNDS);
  current = B;
  manager.invalidate();
  const firstB = await manager.show(BOUNDS);
  current = authority("service-1", 5, "opaque_owner_a");
  manager.invalidate();
  const secondA = await manager.show(BOUNDS);

  assert.equal(firstA.ready, true);
  assert.equal(firstB.ready, true);
  assert.equal(secondA.ready, true);
  assert.deepEqual(partitions, [
    "persist:catalyst-qcc-opaque_owner_a",
    "persist:catalyst-qcc-opaque_owner_b",
    "persist:catalyst-qcc-opaque_owner_a",
  ]);
  assert.equal(hosts.length, 3);
  assert.equal(hosts[0].stop.mock.callCount(), 1);
  assert.equal(hosts[1].stop.mock.callCount(), 1);
  assert.equal(hosts[2].show.mock.callCount(), 1);
});

test("stale handles and stale browser responses fail closed after authority invalidation", async () => {
  let current = A;
  let finishCommand;
  const commandResult = new Promise((resolve) => { finishCommand = resolve; });
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a", commandResult);
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => current,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
    createHandle: () => "opaque-handle-00000001",
  });
  const shown = await manager.show(BOUNDS);
  const pending = manager.dispatch(command(A));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.dispatchCommand.mock.callCount(), 1);

  current = B;
  manager.invalidate();
  finishCommand({ id: "command-1", ok: true, data: { private: true } });
  const result = await pending;

  assert.deepEqual(manager.resize(shown.handle, BOUNDS), { ready: false });
  assert.equal(result.ok, false);
  assert.equal(Object.hasOwn(result, "data"), false);
  assert.deepEqual(result.browserScope, A);
  assert.equal(host.stop.mock.callCount(), 1);
  assert.equal(manager.activeWorkCount(), 0);
});

test("retired in-flight hosts remain busy until their command settles", async () => {
  let finishCommand;
  const host = fakeHost(
    "persist:catalyst-qcc-opaque_owner_a",
    new Promise((resolve) => { finishCommand = resolve; }),
  );
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => A,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
  });

  const pending = manager.dispatch(command(A));
  await new Promise((resolve) => setImmediate(resolve));
  manager.invalidate();

  assert.equal(manager.activeWorkCount(), 1);
  assert.equal(host.stop.mock.callCount(), 1);
  finishCommand({ id: "command-1", ok: true, data: null });
  assert.equal((await pending).ok, false);
  assert.equal(manager.activeWorkCount(), 0);
});

test("stop is idempotent and prevents later host creation", async () => {
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => A,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
  });
  await manager.show(BOUNDS);

  manager.stop();
  manager.stop();

  assert.equal(host.stop.mock.callCount(), 1);
  assert.deepEqual(await manager.show(BOUNDS), { ready: false });
  assert.equal((await manager.dispatch(command(A))).ok, false);
});

test("a directly observed authority change retires the old host before reuse", async () => {
  let current = A;
  const hosts = [];
  const partitions = [];
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => current,
    fromPartition: (partition) => {
      partitions.push(partition);
      return {};
    },
    createBrowserHost: () => {
      const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
      hosts.push(host);
      return host;
    },
    createHandle: () => `opaque-handle-${String(hosts.length).padStart(8, "0")}`,
  });
  assert.equal((await manager.show(BOUNDS)).ready, true);

  current = authority("service-1", 4, "opaque_owner_a");
  assert.deepEqual(await manager.show(BOUNDS), { ready: false });
  assert.equal(hosts[0].stop.mock.callCount(), 1);
  assert.equal((await manager.show(BOUNDS)).ready, true);

  assert.equal(hosts.length, 2);
  assert.deepEqual(partitions, [
    "persist:catalyst-qcc-opaque_owner_a",
    "persist:catalyst-qcc-opaque_owner_a",
  ]);
});

test("show retires a host when its confirmation observes a new authority", async () => {
  const authorities = [A, B];
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => authorities.shift() || B,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
  });

  assert.deepEqual(await manager.show(BOUNDS), { ready: false });
  assert.equal(host.stop.mock.callCount(), 1);
});

test("dispatch retires a host when its completion observes a new authority", async () => {
  const authorities = [A, B];
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => authorities.shift() || B,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
  });

  assert.equal((await manager.dispatch(command(A))).ok, false);
  assert.equal(host.stop.mock.callCount(), 1);
});

test("a failed host command still confirms authority before releasing its owner", async () => {
  const authorities = [A, B];
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  host.dispatchCommand = mock.fn(async () => { throw new Error("closed page"); });
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => authorities.shift() || B,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
  });

  assert.equal((await manager.dispatch(command(A))).ok, false);
  assert.equal(host.stop.mock.callCount(), 1);
  assert.equal(manager.activeWorkCount(), 0);
});

test("dispatch remains busy through its final authority confirmation", async () => {
  let confirmAuthority;
  let authorityReads = 0;
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => {
      authorityReads += 1;
      if (authorityReads === 1) return A;
      return new Promise((resolve) => { confirmAuthority = resolve; });
    },
    fromPartition: () => ({}),
    createBrowserHost: () => fakeHost("persist:catalyst-qcc-opaque_owner_a"),
  });

  const pending = manager.dispatch(command(A));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.activeWorkCount(), 1);
  confirmAuthority(A);
  assert.equal((await pending).ok, true);
  assert.equal(manager.activeWorkCount(), 0);
});

test("a command deadline retires its host and releases busy state", async () => {
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a", new Promise(() => {}));
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => A,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
    commandTimeoutMs: 1,
  });

  assert.equal((await manager.dispatch(command(A))).ok, false);
  assert.equal(host.stop.mock.callCount(), 1);
  assert.equal(manager.activeWorkCount(), 0);
});

test("a superseded show cannot publish a handle or hide the newer surface", async () => {
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  let nextHandle = 0;
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => A,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
    createHandle: () => `opaque-handle-${String(++nextHandle).padStart(8, "0")}`,
  });

  const older = manager.show(BOUNDS);
  const newer = manager.show(BOUNDS);
  assert.deepEqual(await older, { ready: false });
  assert.equal((await newer).ready, true);
  assert.equal(host.show.mock.callCount(), 1);
  assert.equal(host.suspend.mock.callCount(), 0);
});

test("an invalid generated handle cannot leave a QCC view attached", async () => {
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => A,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
    createHandle: () => "short",
  });

  assert.deepEqual(await manager.show(BOUNDS), { ready: false });
  assert.equal(host.hide.mock.callCount(), 1);
});

test("foreign scope, malformed namespace, and Renderer-chosen identity fields are rejected", async () => {
  const host = fakeHost("persist:catalyst-qcc-opaque_owner_a");
  const manager = createQccBrowserPartitionManager({
    authorityProvider: async () => A,
    fromPartition: () => ({}),
    createBrowserHost: () => host,
  });

  assert.equal((await manager.dispatch(command(B))).ok, false);
  assert.equal((await manager.dispatch({ ...command(A), accountId: "forged" })).ok, false);
  assert.equal(host.dispatchCommand.mock.callCount(), 0);
  assert.equal(qccPartitionName("../owner"), null);
  assert.equal(qccPartitionName("raw@email.example"), null);
});

test("host-only authority parsing accepts no extra fields", async () => {
  const request = mock.fn(async () => ({
    status: 200,
    body: Buffer.from(JSON.stringify(A)).toString("base64"),
  }));
  assert.deepEqual(await readQccBrowserAuthority(request), A);
  assert.deepEqual(request.mock.calls[0].arguments[0], {
    method: "GET",
    path: "/v1/desktop/qcc-browser/authority",
    headers: [["accept", "application/json"]],
  });

  const extra = async () => ({
    status: 200,
    body: Buffer.from(JSON.stringify({ ...A, accountId: "forged" })).toString("base64"),
  });
  assert.equal(await readQccBrowserAuthority(extra), null);
});

test("ordinary Browser commands remain on the default Machine-scoped host", async () => {
  const qcc = { dispatch: mock.fn(async () => ({ ok: true, target: "qcc" })) };
  const ordinary = { dispatchCommand: mock.fn(async () => ({ ok: true, target: "default" })) };
  const dispatch = createScopedBrowserCommandDispatcher({
    qccManagerProvider: () => qcc,
    defaultHostProvider: () => ordinary,
  });

  assert.equal((await dispatch(command(A))).target, "qcc");
  assert.equal((await dispatch({ id: "ordinary", session: "catalyst-agent-browser" })).target, "default");
  assert.equal(qcc.dispatch.mock.callCount(), 1);
  assert.equal(ordinary.dispatchCommand.mock.callCount(), 1);
});

test("ordinary Browser uses a fresh Machine partition and leaves the legacy partition sealed", () => {
  assert.equal(BROWSER_MACHINE_PARTITION, "persist:catalyst-opencli-machine-v2");
});

test("account authority mutations invalidate before forwarding even when a query is present", () => {
  assert.equal(isProductAccountAuthorityMutation({
    method: "post",
    path: "/v1/account/refresh?request=1",
  }), true);
  assert.equal(isProductAccountAuthorityMutation({
    method: "POST",
    path: "/v1/account/logout?request=1",
  }), true);
  assert.equal(isProductAccountAuthorityMutation({
    method: "POST",
    path: "https://foreign.invalid/v1/account/logout",
  }), false);
  assert.equal(isProductAccountAuthorityMutation({
    method: "GET",
    path: "/v1/account/refresh",
  }), false);
});

function authority(serviceInstanceId, accountEpoch, ownerNamespaceId) {
  return { serviceInstanceId, accountEpoch, ownerNamespaceId };
}

function command(browserScope) {
  return {
    id: "command-1",
    action: "exec",
    code: "1",
    session: "followed-companies-qcc",
    surface: "user-browser",
    windowMode: "background",
    browserScope,
  };
}

function fakeHost(partition, dispatchResult = null) {
  return {
    close: mock.fn(() => ({})),
    dispatchCommand: mock.fn(async () => dispatchResult ? dispatchResult : ({
      id: "command-1",
      ok: true,
      data: null,
      session: "followed-companies-qcc",
      surface: "user-browser",
      window_mode: "background",
    })),
    hide: mock.fn(() => ({})),
    partition,
    resize: mock.fn(() => ({})),
    setZoom: mock.fn(() => ({})),
    show: mock.fn(() => ({})),
    stop: mock.fn(() => {}),
    suspend: mock.fn(() => ({})),
  };
}

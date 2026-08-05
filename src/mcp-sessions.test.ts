import assert from "node:assert/strict";
import { McpSessionRegistry } from "./mcp-sessions.js";

interface FakeTransport {
  closeCalls: number;
  close(): Promise<void>;
}

function createTransport(closeError?: Error): FakeTransport {
  return {
    closeCalls: 0,
    async close() {
      this.closeCalls += 1;
      if (closeError) throw closeError;
    },
  };
}

let now = 0;
const registry = new McpSessionRegistry<FakeTransport>({
  now: () => now,
  maxSessions: 2,
  handshakeTimeoutMs: 1_000,
});

const firstReservation = registry.tryReserveSlot();
assert.ok(firstReservation);
assert.equal(registry.pendingReservations, 1);
assert.equal(registry.occupiedCapacity, 1);
assert.deepEqual(await firstReservation.evictedCloseResults, []);

const first = createTransport();
registry.commitReservation(firstReservation.id, "first", first);
assert.equal(registry.pendingReservations, 0);
assert.equal(registry.size, 1);
assert.equal(registry.activeRequests, 1);
assert.equal(registry.initializingSessions, 1);
assert.equal(registry.markIdle("first"), true);
assert.equal(registry.completeHandshake("first"), true);

now = 100;
assert.equal(registry.markActive("first"), first);
assert.equal(registry.activeRequests, 1);
assert.equal(registry.markIdle("first"), true);
assert.equal(registry.activeRequests, 0);

const secondReservation = registry.tryReserveSlot();
assert.ok(secondReservation);
const second = createTransport();
registry.commitReservation(secondReservation.id, "second", second);
registry.markIdle("second");
assert.equal(registry.atCapacity, true);

assert.equal(registry.markActive("first"), first);
assert.equal(
  registry.tryReserveSlot(),
  undefined,
  "active requests and initializing sessions must not be evicted when capacity is full",
);
registry.markIdle("first");

registry.completeHandshake("second");
now = 200;
const replacementReservation = registry.tryReserveSlot();
assert.ok(replacementReservation);
assert.deepEqual(await replacementReservation.evictedCloseResults, [{ sessionId: "first" }]);
assert.equal(first.closeCalls, 1);
assert.equal(registry.pendingReservations, 1);
assert.equal(registry.size, 1);
assert.equal(registry.occupiedCapacity, 2);
assert.equal(registry.releaseReservation(replacementReservation.id), true);

const boundary = new McpSessionRegistry<FakeTransport>({ maxSessions: 2 });
const boundaryOne = boundary.tryReserveSlot();
const boundaryTwo = boundary.tryReserveSlot();
const boundaryThree = boundary.tryReserveSlot();
assert.ok(boundaryOne);
assert.ok(boundaryTwo);
assert.equal(boundaryThree, undefined);
assert.equal(boundary.pendingReservations, 2);
assert.equal(boundary.occupiedCapacity, 2);
boundary.releaseReservation(boundaryOne.id);
boundary.releaseReservation(boundaryTwo.id);

const pendingRegistry = new McpSessionRegistry<FakeTransport>({
  now: () => now,
  maxSessions: 1,
  handshakeTimeoutMs: 500,
});
const pendingReservation = pendingRegistry.tryReserveSlot();
assert.ok(pendingReservation);
const pending = createTransport();
pendingRegistry.attachReservationTransport(pendingReservation.id, pending);
now = 699;
assert.deepEqual(await pendingRegistry.closeStaleHandshakes(), []);
assert.equal(pendingRegistry.pendingReservations, 1);
now = 700;
assert.deepEqual(
  await pendingRegistry.closeStaleHandshakes(),
  [{ sessionId: pendingReservation.id }],
);
assert.equal(pending.closeCalls, 1);
assert.equal(pendingRegistry.pendingReservations, 0);
assert.equal(pendingRegistry.occupiedCapacity, 0);

const handshakeRegistry = new McpSessionRegistry<FakeTransport>({
  now: () => now,
  maxSessions: 1,
  handshakeTimeoutMs: 500,
});
const handshakeReservation = handshakeRegistry.tryReserveSlot();
assert.ok(handshakeReservation);
const handshake = createTransport();
handshakeRegistry.commitReservation(handshakeReservation.id, "handshake", handshake);
assert.equal(
  handshakeRegistry.activeRequests,
  1,
  "a stuck initialize request remains in flight until its deadline",
);
now = 1_199;
assert.deepEqual(await handshakeRegistry.closeStaleHandshakes(), []);
assert.equal(handshake.closeCalls, 0);
now = 1_200;
assert.deepEqual(
  await handshakeRegistry.closeStaleHandshakes(),
  [{ sessionId: "handshake" }],
);
assert.equal(handshake.closeCalls, 1);
assert.equal(handshakeRegistry.size, 0);

const idleRegistry = new McpSessionRegistry<FakeTransport>({ now: () => now });
const idleReservation = idleRegistry.tryReserveSlot();
assert.ok(idleReservation);
const idle = createTransport();
idleRegistry.commitReservation(idleReservation.id, "idle", idle);
idleRegistry.markIdle("idle");
idleRegistry.completeHandshake("idle");
now = 2_500;
assert.deepEqual(await idleRegistry.closeIdle(1_000), [{ sessionId: "idle" }]);
assert.equal(idle.closeCalls, 1);

const excessRegistry = new McpSessionRegistry<FakeTransport>({ now: () => now });
const activeReservation = excessRegistry.tryReserveSlot();
const initializingReservation = excessRegistry.tryReserveSlot();
const evictableReservation = excessRegistry.tryReserveSlot();
assert.ok(activeReservation);
assert.ok(initializingReservation);
assert.ok(evictableReservation);
const active = createTransport();
const initializing = createTransport();
const evictable = createTransport();
excessRegistry.commitReservation(activeReservation.id, "active", active);
excessRegistry.commitReservation(initializingReservation.id, "initializing", initializing);
excessRegistry.commitReservation(evictableReservation.id, "evictable", evictable);
excessRegistry.markIdle("evictable");
excessRegistry.completeHandshake("evictable");
assert.deepEqual(
  await excessRegistry.closeExcess(1),
  [{ sessionId: "evictable" }],
);
assert.equal(excessRegistry.size, 2);
assert.equal(active.closeCalls, 0);
assert.equal(initializing.closeCalls, 0);
assert.equal(evictable.closeCalls, 1);
await excessRegistry.closeAll();

const closeError = new Error("close failed");
const failingRegistry = new McpSessionRegistry<FakeTransport>();
const failingReservation = failingRegistry.tryReserveSlot();
assert.ok(failingReservation);
const failing = createTransport(closeError);
failingRegistry.commitReservation(failingReservation.id, "failing", failing);
failingRegistry.markIdle("failing");
const failingResults = await failingRegistry.closeAll();
assert.equal(failingResults[0]?.sessionId, "failing");
assert.equal(failingResults[0]?.error, closeError);
assert.equal(failingRegistry.size, 0);

let finishDelayedClose: (() => void) | undefined;
let delayedCloseResolved = false;
const delayedTransport: FakeTransport = {
  closeCalls: 0,
  close() {
    this.closeCalls += 1;
    return new Promise<void>((resolve) => {
      finishDelayedClose = resolve;
    });
  },
};
const delayedRegistry = new McpSessionRegistry<FakeTransport>();
const delayedReservation = delayedRegistry.tryReserveSlot();
assert.ok(delayedReservation);
delayedRegistry.attachReservationTransport(delayedReservation.id, delayedTransport);
const delayedClose = delayedRegistry.closeAll();
void delayedClose.then(() => {
  delayedCloseResolved = true;
});
await Promise.resolve();
assert.equal(delayedCloseResolved, false);
assert.equal(delayedTransport.closeCalls, 1);
finishDelayedClose?.();
await delayedClose;
assert.equal(delayedCloseResolved, true);
assert.equal(delayedRegistry.pendingReservations, 0);

assert.throws(
  () => registry.markIdle("second"),
  /activity underflow/,
);

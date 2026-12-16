// Unit tests of the queue of the registry (node --test): a call that finds
// no free slot waits for one, first in first out, and gets "full", "gone" or
// "shutdown" when it gets none. No engine: conversations are plain objects.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Registry } from "../src/conversation.mjs";

function registry(max, queueMs) {
  const lines = [];
  const r = new Registry({
    maxConversations: max,
    idleMs: 60_000,
    callMs: 60_000,
    queueMs,
    stateDir: mkdtempSync(join(tmpdir(), "bridge-queue-")),
    clientApp: "test",
    log: (event, fields) => lines.push({ event, ...fields }),
  });
  r.lines = lines;
  return r;
}

// A live conversation with a call in work (its sink).
function busy(r) {
  const c = {
    ref: String(r.all.size),
    sink: {},
    touched: 0,
    closed: null,
    close(reason) {
      this.closed = reason;
      r.all.delete(this);
    },
  };
  r.all.add(c);
  return c;
}

test("a call waits for a slot and gets it when a call ends", async () => {
  const r = registry(1, 5_000);
  const c = busy(r);
  assert.equal(r.takeRoom(), false);
  const waiting = r.waitRoom(new EventEmitter());
  assert.equal(r.waiters.length, 1);
  c.sink = null;
  r.pump();
  assert.equal(await waiting, "room");
  assert.equal(c.closed, "evicted");
  assert.equal(r.reserved, 1);
  r.claim();
  assert.equal(r.reserved, 0);
  assert.equal(r.waiters.length, 0);
});

test("the calls that wait get the free slots first in first out", async () => {
  const r = registry(1, 5_000);
  const c = busy(r);
  const order = [];
  const first = r.waitRoom(new EventEmitter()).then((o) => order.push(["first", o]));
  const second = r.waitRoom(new EventEmitter()).then((o) => order.push(["second", o]));
  assert.equal(r.takeRoom(), false, "a new call does not pass the calls that wait");
  c.sink = null;
  r.pump();
  await first;
  assert.deepEqual(order, [["first", "room"]]);
  assert.equal(r.waiters.length, 1, "the slot held for the first call is not free");
  r.refuseWaiting();
  await second;
  assert.deepEqual(order[1], ["second", "shutdown"]);
});

test("a call that gets no slot in the queue time gets full", async () => {
  const r = registry(1, 50);
  busy(r);
  assert.equal(await r.waitRoom(new EventEmitter()), "full");
  assert.equal(r.waiters.length, 0);
});

test("a call whose caller left leaves the queue", async () => {
  const r = registry(1, 5_000);
  busy(r);
  const res = new EventEmitter();
  const waiting = r.waitRoom(res);
  res.emit("close");
  assert.equal(await waiting, "gone");
  assert.equal(r.waiters.length, 0);
});

test("without a queue time a call gets full at once", async () => {
  const r = registry(1, 0);
  busy(r);
  assert.equal(await r.waitRoom(new EventEmitter()), "full");
});

test("closeAll goes on past a conversation whose end throws", () => {
  const r = registry(2, 0);
  const bad = busy(r);
  bad.close = () => {
    throw Object.assign(new Error("busy"), { code: "ENOTEMPTY" });
  };
  const good = busy(r);
  r.closeAll("shutdown");
  assert.equal(good.closed, "shutdown");
  assert.deepEqual(
    r.lines.filter((l) => l.event === "close_error").map((l) => l.code),
    ["ENOTEMPTY"],
  );
});

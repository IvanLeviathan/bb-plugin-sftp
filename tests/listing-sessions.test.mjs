import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ListingSessions } from "../src/listing-sessions.ts";

test("different directories reuse one connection, different profiles do not", async () => {
  const pool = new ListingSessions();
  let connections = 0, closed = 0;
  const connect = async () => ({ id: ++connections, close: () => closed++ });
  try {
    assert.equal(await pool.run("profile-a", connect, async c => c.id), 1);
    assert.equal(await pool.run("profile-a", connect, async c => c.id), 1);
    assert.equal(await pool.run("profile-b", connect, async c => c.id), 2);
  } finally { pool.dispose(); }
  assert.equal(closed, 2);
});

test("simultaneous reads are serialized on the same connection", async () => {
  const pool = new ListingSessions();
  let active = 0, maxActive = 0, connections = 0;
  const read = async () => { active++; maxActive = Math.max(active, maxActive); await delay(5); active--; };
  try {
    await Promise.all(Array.from({ length: 4 }, () => pool.run("server", async () => { connections++; return { close() {} }; }, read)));
    assert.equal(connections, 1);
    assert.equal(maxActive, 1);
  } finally { pool.dispose(); }
});

test("a stale connection is replaced and the directory read retried once", async () => {
  const pool = new ListingSessions();
  let connections = 0, closed = 0, fail = false;
  const connect = async () => ({ id: ++connections, close: () => closed++ });
  const read = async c => { if (c.id === 1 && fail) throw new Error("Socket closed"); return c.id; };
  try {
    await pool.run("server", connect, read);
    fail = true;
    assert.equal(await pool.run("server", connect, read), 2);
    assert.equal(connections, 2);
    assert.equal(closed, 1);
  } finally { pool.dispose(); }
});

test("fresh connection failures are not automatically retried", async () => {
  const pool = new ListingSessions();
  let connections = 0;
  try {
    await assert.rejects(pool.run("server", async () => { connections++; throw new Error("Authentication failed"); }, async () => {}));
    assert.equal(connections, 1);
  } finally { pool.dispose(); }
});

test("idle connections are closed and recreated on the next read", async () => {
  const pool = new ListingSessions(10);
  let connections = 0, closed = 0;
  const connect = async () => ({ id: ++connections, close: () => closed++ });
  try {
    await pool.run("server", connect, async c => c.id);
    await delay(25);
    assert.equal(closed, 1);
    assert.equal(await pool.run("server", connect, async c => c.id), 2);
  } finally { pool.dispose(); }
});

test("cancellation closes the active connection without reconnecting", async () => {
  const pool = new ListingSessions();
  const controller = new AbortController();
  let connections = 0, closed = 0;
  try {
    const result = pool.run("server", async () => { connections++; return { close: () => closed++ }; }, async () => { controller.abort(new Error("cancelled")); await new Promise(() => {}); }, controller.signal);
    await assert.rejects(result, /cancelled/);
    assert.equal(connections, 1);
    assert.equal(closed, 1);
  } finally { pool.dispose(); }
});

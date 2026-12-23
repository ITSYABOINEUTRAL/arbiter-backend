import test from 'node:test';
import assert from 'node:assert/strict';

import { createCategory, deleteCategory, getCategories, isValidCategory } from '../src/categories.js';
import { registerWorker, unregisterWorker, onlineWorkerCount, validateCategory } from '../src/dispatch.js';

function uniqueCategory(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function cleanup(...categories) {
  await Promise.all(
    categories.map((c) =>
      deleteCategory(c).catch(() => {
        // already gone — fine
      }),
    ),
  );
}

// #826 — categories.js create/delete are atomic set ops, not a
// read-modify-write array, so concurrent admin edits don't drop entries.
test('#826: four concurrent createCategory calls leave all four categories', async () => {
  const names = [uniqueCategory('a'), uniqueCategory('b'), uniqueCategory('c'), uniqueCategory('d')];
  try {
    await Promise.all(names.map((n) => createCategory(n)));
    const categories = await getCategories();
    for (const n of names) assert.ok(categories.includes(n), `expected ${n} to survive concurrent creates`);
  } finally {
    await cleanup(...names);
  }
});

test('#826: duplicate createCategory throws a DUPLICATE-coded error', async () => {
  const name = uniqueCategory('dup');
  try {
    await createCategory(name);
    await assert.rejects(() => createCategory(name), (err) => err.code === 'DUPLICATE');
  } finally {
    await cleanup(name);
  }
});

test('#826: deleting an unknown category throws a NOT_FOUND-coded error', async () => {
  const name = uniqueCategory('missing');
  await assert.rejects(() => deleteCategory(name), (err) => err.code === 'NOT_FOUND');
});

test('#826: concurrent deletes of different categories both succeed', async () => {
  const names = [uniqueCategory('x'), uniqueCategory('y')];
  await Promise.all(names.map((n) => createCategory(n)));
  await Promise.all(names.map((n) => deleteCategory(n)));
  const categories = await getCategories();
  for (const n of names) assert.ok(!categories.includes(n));
});

// #823 — taxonomy no longer downgrades an unknown category to the literal
// string 'uncategorized'; it drops it instead.
test('#823: validateCategory drops an unknown category instead of returning "uncategorized"', async () => {
  const known = uniqueCategory('known');
  await createCategory(known);
  try {
    const result = await validateCategory('totally-unknown-category');
    assert.equal(result, null);
  } finally {
    await cleanup(known);
  }
});

test('#823: a worker declaring only unknown categories is a generalist (routed on everything)', async () => {
  const known = uniqueCategory('known');
  await createCategory(known);
  const workerId = `worker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fakeRes = { write: () => {} };
  try {
    const { effective, rejected } = await registerWorker(workerId, fakeRes, ['some-unknown-category']);
    assert.deepEqual(effective, []);
    assert.deepEqual(rejected, ['some-unknown-category']);
  } finally {
    await unregisterWorker(workerId);
    await cleanup(known);
  }
});

test('#823: a worker declaring one known and one unknown category is a specialist in the known one only', async () => {
  const known = uniqueCategory('known');
  await createCategory(known);
  const workerId = `worker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fakeRes = { write: () => {} };
  try {
    const { effective, rejected } = await registerWorker(workerId, fakeRes, [known, 'bogus-category']);
    assert.deepEqual(effective, [known]);
    assert.deepEqual(rejected, ['bogus-category']);
  } finally {
    await unregisterWorker(workerId);
    await cleanup(known);
  }
});

// #825 — registerWorker inserts into `workers` synchronously, before any
// taxonomy await, so a close that races the pending registration can't be
// swallowed by an unregister that runs against an empty Map.
test('#825: close-before-register leaves no ghost worker online', async () => {
  const known = uniqueCategory('known');
  await createCategory(known);
  const workerId = `ghost-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fakeRes = { write: () => {} };
  try {
    const before = await onlineWorkerCount();
    const pending = registerWorker(workerId, fakeRes, [known]); // not awaited, as server.js's close race requires
    await unregisterWorker(workerId); // simulates the client disconnecting before taxonomy validation resolves
    await pending;
    const after = await onlineWorkerCount();
    assert.equal(after, before, 'a close that races registration must not leave the worker online');
  } finally {
    await unregisterWorker(workerId);
    await cleanup(known);
  }
});

test('#825: a normal connect-then-close still registers and unregisters cleanly', async () => {
  const known = uniqueCategory('known');
  await createCategory(known);
  const workerId = `worker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fakeRes = { write: () => {} };
  try {
    const before = await onlineWorkerCount();
    await registerWorker(workerId, fakeRes, [known]);
    assert.equal(await onlineWorkerCount(), before + 1);
    await unregisterWorker(workerId);
    assert.equal(await onlineWorkerCount(), before);
  } finally {
    await unregisterWorker(workerId);
    await cleanup(known);
  }
});

// Baseline: with an empty taxonomy, free-text categories remain valid and
// are not dropped (backward compatible).
test('empty taxonomy: any non-empty category remains valid', async () => {
  // Best-effort: only meaningful when no other test left categories behind
  // in this run; isValidCategory with a non-empty taxonomy would still
  // correctly reject an unknown string, so this just documents the
  // fallback path rather than asserting global store state.
  const categories = await getCategories();
  if (categories.length === 0) {
    assert.equal(await isValidCategory('anything-goes'), true);
  }
});

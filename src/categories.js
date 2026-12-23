import { store } from './store.js';
import { config } from './config.js';

/**
 * Configurable category taxonomy management. When configured, dispatch.js's
 * normalizeCategory validates worker-declared and payer-submitted categories
 * against this list. When empty, falls back to free-text validation (trim +
 * lowercase only), so existing deployments without an admin-managed list
 * continue to work unchanged.
 *
 * Storage: a durable Redis/in-memory SET (SADD/SREM/SMEMBERS), not a plain
 * array, so two concurrent create/delete calls are two independent atomic
 * ops instead of a read-modify-write race that drops whichever write loses
 * (#826). No TTL (same choice as reputation/payer indexes).
 */

const CATEGORY_INDEX_KEY = 'known-categories';

/**
 * Get all configured categories. Returns an empty array if none are set.
 */
export async function getCategories(readStore = store) {
  const members = await readStore.smembers(CATEGORY_INDEX_KEY);
  return members.slice().sort();
}

/**
 * Check if a category is valid. If taxonomy is configured, validates against
 * it; otherwise any non-empty string is valid (backward compatible).
 */
export async function isValidCategory(category, readStore = store) {
  if (!category || String(category).trim() === '') return false;
  const categories = await getCategories(readStore);
  if (categories.length === 0) return true; // empty taxonomy = all strings allowed
  const normalized = String(category).trim().toLowerCase();
  return categories.includes(normalized);
}

/**
 * Create a new category. Validates that it's a non-empty string, within the
 * configured length and count caps, and not already in the taxonomy.
 * Throws with `err.code` set so callers (admin.js/server.js) can map it to
 * the right HTTP status: 'DUPLICATE' (-> 409), 'TOO_LONG' | 'CAP_EXCEEDED'
 * (-> 400).
 */
export async function createCategory(category) {
  const normalized = String(category).trim().toLowerCase();
  if (normalized === '') {
    const err = new Error('category cannot be empty');
    err.code = 'INVALID';
    throw err;
  }
  if (normalized.length > config.maxCategoryLength) {
    const err = new Error(`category exceeds maximum length of ${config.maxCategoryLength}`);
    err.code = 'TOO_LONG';
    throw err;
  }
  // Checked before the atomic add purely to give a clearer error when the
  // taxonomy is already full; sadd() below is what actually makes the
  // duplicate check and the write atomic, not this read.
  const existing = await getCategories();
  if (existing.length >= config.maxCategoryCount && !existing.includes(normalized)) {
    const err = new Error(`taxonomy is at its maximum of ${config.maxCategoryCount} categories`);
    err.code = 'CAP_EXCEEDED';
    throw err;
  }
  // SADD is atomic and reports whether the member was newly added, so two
  // concurrent creates of the same category can't both believe they won,
  // and two creates of different categories can't clobber each other.
  const added = await store.sadd(CATEGORY_INDEX_KEY, normalized);
  if (added === 0) {
    const err = new Error(`category "${normalized}" already exists`);
    err.code = 'DUPLICATE';
    throw err;
  }
}

/**
 * Delete a category from the taxonomy. Throws with `err.code = 'NOT_FOUND'`
 * (-> 404) when the category isn't present.
 */
export async function deleteCategory(category) {
  const normalized = String(category).trim().toLowerCase();
  // SREM is atomic and reports whether it actually removed anything, so
  // concurrent deletes of different categories can't lose each other's
  // writes the way `getCategories()` + `store.set(filtered)` could.
  const removed = await store.srem(CATEGORY_INDEX_KEY, normalized);
  if (!removed) {
    const err = new Error(`category "${normalized}" not found`);
    err.code = 'NOT_FOUND';
    throw err;
  }
}

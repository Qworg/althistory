import '@testing-library/jest-dom';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from 'dotenv';

// Load environment variables for tests
config();

// Set test environment variables if not already set
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'test';
}

// Enable local execution for tests to avoid requiring external databases
if (!process.env.LOCAL_EXECUTION_ENABLED) {
  process.env.LOCAL_EXECUTION_ENABLED = 'true';
}

// Each test file gets a store of its own: left at the default, every file
// wrote into the developer's ./data, and files running side by side raced on
// its graph index (a graph one created could vanish from another's list).
if (!process.env.LOCAL_DATA_DIR) {
  process.env.LOCAL_DATA_DIR = mkdtempSync(join(tmpdir(), 'althistory-test-'));
}

// Writes are still atomic (temporary file, then rename), which is what a
// killed process needs; the fsync that guards against a power loss is skipped,
// as the suite writes thousands of files. A test of the flush sets it back.
if (!process.env.STORAGE_FSYNC) {
  process.env.STORAGE_FSYNC = 'false';
}

// Set default test database configuration
if (!process.env.NEO4J_URI) {
  process.env.NEO4J_URI = 'bolt://localhost:7687';
}
if (!process.env.NEO4J_USERNAME) {
  process.env.NEO4J_USERNAME = 'neo4j';
}
if (!process.env.NEO4J_PASSWORD) {
  process.env.NEO4J_PASSWORD = 'password';
}
if (!process.env.NEO4J_DATABASE) {
  process.env.NEO4J_DATABASE = 'test';
}

// Set Redis defaults
if (!process.env.REDIS_HOST) {
  process.env.REDIS_HOST = 'localhost';
}
if (!process.env.REDIS_PORT) {
  process.env.REDIS_PORT = '6379';
}

// Global test timeout for database operations
const originalTimeout = setTimeout;
// `Object.assign` keeps the *type* of the global identical to Node's
// `setTimeout` (which carries extra members such as `__promisify__`, so a bare
// replacement arrow function is not assignable) while installing the capped
// implementation as the callable.
global.setTimeout = Object.assign(
  (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    originalTimeout(callback, Math.min(delay ?? 0, 5000), ...args),
  setTimeout
);

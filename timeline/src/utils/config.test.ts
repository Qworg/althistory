import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadConfig } from './config';
import { ConfigurationError } from './errors';

describe('Configuration System', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Reset environment variables
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
  });

  describe('MERGE_TIMEOUT_MS', () => {
    it('is a minute unless it is set, and refuses one no merge could finish in', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      delete process.env.MERGE_TIMEOUT_MS;
      expect(loadConfig().performance.mergeTimeoutMs).toBe(60000);
      process.env.MERGE_TIMEOUT_MS = '180000';
      expect(loadConfig().performance.mergeTimeoutMs).toBe(180000);
      process.env.MERGE_TIMEOUT_MS = '5';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      // Read as every other time is (see "numbers" below).
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      process.env.MERGE_TIMEOUT_MS = 'soon';
      expect(loadConfig().performance.mergeTimeoutMs).toBe(60000);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('MERGE_TIMEOUT_MS=soon is not a whole number'));
      warn.mockRestore();
    });
  });

  describe('API_AUTH_REQUIRED (the entity routes)', () => {
    // `/api/events`, `/api/arcs`, `/api/causal`, `/api/temporal` and
    // `/api/inference` used to be mounted without authentication. They now
    // require a key unless this switch says otherwise; the default is the
    // whole policy, so it is pinned here rather than only in a router test.
    it('defaults to required outside local execution', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      delete process.env.API_AUTH_REQUIRED;

      expect(loadConfig().apiAuth.required).toBe(true);
    });

    it('defaults to anonymous under local execution, so npm run dev needs no key', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      delete process.env.API_AUTH_REQUIRED;

      expect(loadConfig().apiAuth.required).toBe(false);
    });

    it('lets an explicit value win in both modes', () => {
      process.env.NODE_ENV = 'test';

      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      process.env.API_AUTH_REQUIRED = 'true';
      expect(loadConfig().apiAuth.required).toBe(true);

      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      process.env.API_AUTH_REQUIRED = 'false';
      expect(loadConfig().apiAuth.required).toBe(false);
    });

    it('refuses a value that is not a boolean rather than guess', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';

      for (const value of ['yes-please', 'ture', ' ']) {
        process.env.API_AUTH_REQUIRED = value;

        let caught: unknown;
        try {
          loadConfig();
        } catch (error) {
          caught = error;
        }

        expect(caught, value).toBeInstanceOf(ConfigurationError);
        const cause = (caught as ConfigurationError).cause as ConfigurationError;
        expect(cause.message).toContain('API_AUTH_REQUIRED');
      }
    });
  });

  describe('placeholder secrets', () => {
    const failure = (): ConfigurationError | undefined => {
      try {
        loadConfig();
        return undefined;
      } catch (error) {
        return (error as ConfigurationError).cause as ConfigurationError;
      }
    };

    it.each(['NEO4J_PASSWORD', 'REDIS_PASSWORD', 'ADMIN_API_KEY'])(
      'refuses to start with %s still set to the CHANGE_ME placeholder',
      (name) => {
        process.env.NODE_ENV = 'production';
        process.env.LOCAL_EXECUTION_ENABLED = 'false';
        process.env.CLOUD_SINGLE_REPLICA_STATE = 'true';
        process.env.NEO4J_URI = 'bolt://neo4j:7687';
        process.env.NEO4J_USERNAME = 'neo4j';
        process.env.NEO4J_PASSWORD = 'a-real-password';
        process.env[name] = 'CHANGE_ME_strong_secret';

        expect(failure()?.message).toContain(name);
      }
    );

    it('starts with real secrets', () => {
      process.env.NODE_ENV = 'production';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      process.env.CLOUD_SINGLE_REPLICA_STATE = 'true';
      process.env.NEO4J_URI = 'bolt://neo4j:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'a-real-password';
      delete process.env.REDIS_PASSWORD;
      delete process.env.ADMIN_API_KEY;

      expect(failure()).toBeUndefined();
    });
  });

  describe('LOCAL_DEV_AUTH_BYPASS', () => {
    const failure = (): ConfigurationError | undefined => {
      try {
        loadConfig();
        return undefined;
      } catch (error) {
        return (error as ConfigurationError).cause as ConfigurationError;
      }
    };

    it('is refused outside local execution', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      process.env.LOCAL_DEV_AUTH_BYPASS = 'true';

      expect(failure()?.message).toContain('LOCAL_DEV_AUTH_BYPASS');
    });

    it('is refused in production, even under local execution', () => {
      process.env.NODE_ENV = 'production';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      process.env.LOCAL_DEV_AUTH_BYPASS = 'true';

      expect(failure()?.message).toContain('LOCAL_DEV_AUTH_BYPASS');
    });

    it('is allowed under local development', () => {
      process.env.NODE_ENV = 'development';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      process.env.LOCAL_DEV_AUTH_BYPASS = 'true';

      expect(failure()).toBeUndefined();
    });
  });

  describe('numbers', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
    });

    it('takes the default, with one warning, for a value that is not a number', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      process.env.QUERY_TIMEOUT_MS = 'unlimited';
      process.env.LOCAL_CACHE_SIZE = 'lots';
      const config = loadConfig();
      loadConfig();
      expect(config.performance.queryTimeoutMs).toBe(2000);
      expect(config.localExecution.cacheSize).toBe(1000);
      expect(warn.mock.calls.flat()).toEqual([
        expect.stringContaining('QUERY_TIMEOUT_MS=unlimited is not a whole number; using 2000 (the default)'),
        expect.stringContaining('LOCAL_CACHE_SIZE=lots is not a whole number; using 1000 (the default)'),
      ]);
      warn.mockRestore();
    });

    it('keeps reading the digits a value starts with, but for a limit that never had an effect', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      process.env.QUERY_TIMEOUT_MS = '5000ms';
      expect(loadConfig().performance.queryTimeoutMs).toBe(5000);
      for (const value of ['10k', '2_000', '1e5', 'unlimited', '99.5']) {
        process.env.MAX_QUERY_RESULTS = value;
        expect(loadConfig().performance.maxQueryResults, value).toBe(10000);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`MAX_QUERY_RESULTS=${value}`));
      }
      warn.mockRestore();
    });

    it('reads a number in quotes, which docker --env-file keeps', () => {
      process.env.PORT = '"4000"';
      process.env.MAX_QUERY_RESULTS = "'50'";
      process.env.LOCAL_EXPORT_ASYNC_ENTITY_THRESHOLD = '"7"';
      const config = loadConfig({ listens: true });
      expect([
        config.port,
        config.performance.maxQueryResults,
        config.localExecution.exportAsyncEntityThreshold,
      ]).toEqual([4000, 50, 7]);
    });

    it('does not read REDIS_PORT in local mode, where a container link may set it to an address', () => {
      process.env.REDIS_PORT = 'tcp://10.0.0.5:6379';
      expect(loadConfig().database.redis.port).toBe(6379);
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      expect(() => loadConfig()).toThrow('Invalid integer value for REDIS_PORT: tcp://10.0.0.5:6379');
    });

    it('reads the digits a port starts with, with a warning', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      for (const value of ['3100/tcp', '3100abc', '3100.0']) {
        process.env.PORT = value;
        process.env.REDIS_PORT = value;
        const config = loadConfig({ listens: true });
        expect([config.port, config.database.redis.port], value).toEqual([3100, 3100]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`PORT=${value} is not a whole number; using 3100.`));
      }
      warn.mockRestore();
    });

    it('holds only the process that listens to PORT', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const value of ['web', '70000', '0', '3200x']) {
        process.env.PORT = value;
        expect(() => loadConfig(), value).not.toThrow();
      }
      expect(warn).not.toHaveBeenCalled();
      process.env.PORT = 'web';
      expect(() => loadConfig({ listens: true })).toThrow(ConfigurationError);
      warn.mockRestore();
    });

    it('takes the default, with a warning, for a quoted number out of range, and stops for a plain one', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const ranged: Array<[string, string, (config: ReturnType<typeof loadConfig>) => number | undefined, number]> = [
        ['QUERY_TIMEOUT_MS', '50', (config) => config.performance.queryTimeoutMs, 2000],
        ['GRAPH_WRITE_WAIT_MS', '50', (config) => config.performance.graphWriteWaitMs, 5000],
        ['CALENDAR_TIMEOUT_MS', '50', (config) => config.performance.calendarTimeoutMs, 60000],
        ['MERGE_TIMEOUT_MS', '50', (config) => config.performance.mergeTimeoutMs, 60000],
        ['MAX_QUERY_RESULTS', '0', (config) => config.performance.maxQueryResults, 10000],
        ['CACHE_EXPIRATION_MS', '50', (config) => config.performance.cacheExpirationMs, 300000],
        ['LOCAL_CACHE_SIZE', '100001', (config) => config.localExecution.cacheSize, 1000],
        ['LOCAL_PERSISTENCE_INTERVAL', '50', (config) => config.localExecution.persistenceInterval, 30000],
        ['LOCAL_BACKUP_INTERVAL', '50', (config) => config.localExecution.backupInterval, 300000],
        ['LOCAL_MAX_MEMORY_MB', '9000', (config) => config.localExecution.maxMemoryUsage, 512],
      ];
      for (const [name, value, read, usual] of ranged) {
        process.env[name] = `"${value}"`;
        expect(read(loadConfig()), name).toBe(usual);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(`${name}=${value} is out of range`));
        process.env[name] = value;
        expect(() => loadConfig(), name).toThrow(ConfigurationError);
        delete process.env[name];
      }
      warn.mockRestore();
    });

    it('names the setting and its value in the message it stops with, but not a secret', () => {
      process.env.PORT = 'web';
      expect(() => loadConfig({ listens: true })).toThrow(/^Failed to load application configuration: .*PORT: web$/);
      process.env.PORT = '70000';
      expect(() => loadConfig({ listens: true })).toThrow('Port must be between 1 and 65535 (PORT=70000)');
      delete process.env.PORT;
      process.env.NODE_ENV = 'production';
      process.env.ADMIN_API_KEY = 'CHANGE_ME_please';
      expect(() => loadConfig()).toThrow(/ADMIN_API_KEY(?!.*please)/);
    });

    it('takes the default for a blank one', () => {
      process.env.MAX_QUERY_RESULTS = '';
      process.env.LOCAL_CACHE_SIZE = ' ';
      const config = loadConfig();
      expect(config.performance.maxQueryResults).toBe(10000);
      expect(config.localExecution.cacheSize).toBe(1000);
    });
  });

  describe('TRUST_PROXY', () => {
    it.each([
      [undefined, false],
      ['', false],
      ['false', false],
      ['true', true],
      ['1', 1],
      ['loopback, 10.0.0.0/8', 'loopback, 10.0.0.0/8'],
    ])('reads %j as %j', (raw, expected) => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      if (raw === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = raw;

      expect(loadConfig().trustProxy).toEqual(expected);
    });
  });

  describe('HOST (the listen interface)', () => {
    // Local execution defaults to no API key, so it must not default to
    // listening on every interface as well.
    it('listens on loopback only under local execution', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      delete process.env.HOST;
      delete process.env.TAILSCALE;

      expect(loadConfig().host).toBe('127.0.0.1');
    });

    // TAILSCALE=true used to mean 0.0.0.0, i.e. every network the machine is
    // on, not the tailnet (issue #73). Only an explicit HOST opens it now.
    it('stays on loopback under TAILSCALE=true', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      delete process.env.HOST;
      process.env.TAILSCALE = 'true';

      expect(loadConfig().host).toBe('127.0.0.1');
    });

    it('listens on every interface outside local execution (containers)', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      delete process.env.HOST;
      delete process.env.TAILSCALE;

      expect(loadConfig().host).toBe('0.0.0.0');
    });

    it('lets an explicit HOST win', () => {
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      process.env.TAILSCALE = 'true';
      process.env.HOST = '192.0.2.10';

      expect(loadConfig().host).toBe('192.0.2.10');
    });
  });

  describe('cloud state constraint', () => {
    it('should refuse cloud mode without the single-replica acknowledgement', () => {
      // Cloud mode keeps graph metadata, jobs and versions in files, so two
      // replicas would each have their own. The server refuses to start rather
      // than serving state that is silently per-process.
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';
      process.env.NODE_ENV = 'production';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      delete process.env.CLOUD_SINGLE_REPLICA_STATE;

      // `loadConfig` wraps whatever it caught, so the reason to look at is
      // the cause: that is where the requirement and the variable are named.
      let caught: unknown;
      try {
        loadConfig();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ConfigurationError);
      const cause = (caught as ConfigurationError).cause as ConfigurationError;
      expect(cause).toBeInstanceOf(ConfigurationError);
      expect(cause.message).toMatch(/single replica with a persistent volume/);
      expect(cause.configKey).toBe('CLOUD_SINGLE_REPLICA_STATE');
    });

    it('should accept cloud mode when the deployment is acknowledged as one', () => {
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';
      process.env.NODE_ENV = 'production';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      process.env.CLOUD_SINGLE_REPLICA_STATE = 'true';

      expect(loadConfig().cloudState.singleReplicaAcknowledged).toBe(true);
    });

    it('should not require the acknowledgement in local mode', () => {
      process.env.NODE_ENV = 'production';
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      delete process.env.CLOUD_SINGLE_REPLICA_STATE;

      // Local mode keeps everything in one directory by design, so there is
      // nothing to acknowledge.
      expect(() => loadConfig()).not.toThrow();
      expect(loadConfig().cloudState.singleReplicaAcknowledged).toBe(false);
    });

    it('should skip the check under NODE_ENV=test, which is how the cloud suite runs', () => {
      // The cloud integration suites run cloud mode under NODE_ENV=test, so the
      // check has to stand down there. This test pins that, because the same
      // variable also skips the Neo4j credential checks -- copying a test
      // environment into a deployment would disable both.
      process.env.NODE_ENV = 'test';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      delete process.env.CLOUD_SINGLE_REPLICA_STATE;

      expect(() => loadConfig()).not.toThrow();
    });

    it('should refuse a value that is not a boolean rather than guess', () => {
      process.env.NODE_ENV = 'production';
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';
      process.env.CLOUD_SINGLE_REPLICA_STATE = 'yes-please';

      // `loadConfig` wraps what it catches in a ConfigurationError, so the
      // class alone would not tell a bad boolean apart from the refusal. The
      // cause names the variable that could not be parsed.
      let caught: unknown;
      try {
        loadConfig();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ConfigurationError);
      const cause = (caught as ConfigurationError).cause as ConfigurationError;
      expect(cause.message).toMatch(/Invalid boolean value for CLOUD_SINGLE_REPLICA_STATE/);
    });
  });

  describe('loadConfig', () => {
    it('should load default configuration when no environment variables are set', () => {
      // Set required environment variables
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';
      // Clear NODE_ENV to test default
      delete process.env.NODE_ENV;
      // Clear LOCAL_EXECUTION_ENABLED to test default
      delete process.env.LOCAL_EXECUTION_ENABLED;
      // And the store the test setup points every file at.
      delete process.env.LOCAL_DATA_DIR;
      // Cloud mode now requires the deployment to acknowledge that it is a
      // single replica with a persistent volume; see the tests below.
      process.env.CLOUD_SINGLE_REPLICA_STATE = 'true';

      const config = loadConfig();

      expect(config.port).toBe(3000);
      expect(config.nodeEnv).toBe('development');
      expect(config.localExecution.enabled).toBe(false);
      expect(config.localExecution.dataDirectory).toBe('./data');
      expect(config.localExecution.graphFile).toBe('graph.json');
      expect(config.localExecution.cacheSize).toBe(1000);
      expect(config.localExecution.persistenceInterval).toBe(30000);
      expect(config.localExecution.backupEnabled).toBe(true);
      expect(config.localExecution.backupInterval).toBe(300000);
      expect(config.localExecution.maxMemoryUsage).toBe(512);
    });

    it('should parse local execution environment variables correctly', () => {
      // Set required environment variables
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';

      // Set local execution environment variables
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      process.env.LOCAL_DATA_DIR = '/custom/data';
      process.env.LOCAL_GRAPH_FILE = 'custom-graph.json';
      process.env.LOCAL_CACHE_SIZE = '2000';
      process.env.LOCAL_PERSISTENCE_INTERVAL = '60000';
      process.env.LOCAL_BACKUP_ENABLED = 'false';
      process.env.LOCAL_BACKUP_INTERVAL = '600000';
      process.env.LOCAL_MAX_MEMORY_MB = '1024';

      const config = loadConfig();

      expect(config.localExecution.enabled).toBe(true);
      expect(config.localExecution.dataDirectory).toBe('/custom/data');
      expect(config.localExecution.graphFile).toBe('custom-graph.json');
      expect(config.localExecution.cacheSize).toBe(2000);
      expect(config.localExecution.persistenceInterval).toBe(60000);
      expect(config.localExecution.backupEnabled).toBe(false);
      expect(config.localExecution.backupInterval).toBe(600000);
      expect(config.localExecution.maxMemoryUsage).toBe(1024);
    });

    it('should parse boolean environment variables correctly', () => {
      // Set required environment variables
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';

      // Test different boolean formats
      process.env.LOCAL_EXECUTION_ENABLED = '1';
      process.env.LOCAL_BACKUP_ENABLED = 'yes';

      const config = loadConfig();

      expect(config.localExecution.enabled).toBe(true);
      expect(config.localExecution.backupEnabled).toBe(true);
    });

    it('should throw error for invalid boolean values', () => {
      // Set required environment variables
      process.env.NEO4J_URI = 'bolt://localhost:7687';
      process.env.NEO4J_USERNAME = 'neo4j';
      process.env.NEO4J_PASSWORD = 'password';

      process.env.LOCAL_EXECUTION_ENABLED = 'invalid';

      expect(() => loadConfig()).toThrow(ConfigurationError);
    });

    it('should skip cloud database validation when local execution is enabled', () => {
      // Don't set cloud database environment variables
      process.env.LOCAL_EXECUTION_ENABLED = 'true';

      expect(() => loadConfig()).not.toThrow();
    });

    it('should require cloud database configuration when local execution is disabled', () => {
      process.env.LOCAL_EXECUTION_ENABLED = 'false';
      // Clear NODE_ENV to ensure we're not in test mode
      delete process.env.NODE_ENV;
      // Clear cloud database environment variables to force validation error
      delete process.env.NEO4J_URI;
      delete process.env.NEO4J_USERNAME;
      delete process.env.NEO4J_PASSWORD;

      expect(() => loadConfig()).toThrow(ConfigurationError);
    });
  });

  describe('LOCAL_EXPORT_ASYNC_ENTITY_THRESHOLD', () => {
    beforeEach(() => {
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      delete process.env.LOCAL_EXPORT_ASYNC_ENTITY_THRESHOLD;
    });

    it('is undefined when unset', () => {
      expect(loadConfig().localExecution.exportAsyncEntityThreshold).toBeUndefined();
    });

    it('parses a digits-only value', () => {
      process.env.LOCAL_EXPORT_ASYNC_ENTITY_THRESHOLD = '250';
      expect(loadConfig().localExecution.exportAsyncEntityThreshold).toBe(250);
    });

    it.each(['1e5', '10k', '2.5', '0x10'])('rejects %j instead of letting parseInt truncate it', (value) => {
      process.env.LOCAL_EXPORT_ASYNC_ENTITY_THRESHOLD = value;
      expect(() => loadConfig()).toThrow(ConfigurationError);
    });
  });

  describe('Local Execution Configuration Validation', () => {
    beforeEach(() => {
      // Set minimal required environment variables
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
    });

    it('should validate data directory', () => {
      process.env.LOCAL_DATA_DIR = '';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        // Check the cause for the specific error message
        expect((error as ConfigurationError).cause?.message).toContain('Local data directory cannot be empty');
      }

      process.env.LOCAL_DATA_DIR = '../invalid';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local data directory cannot contain relative path traversal'
        );
      }
    });

    it('should validate graph file', () => {
      process.env.LOCAL_GRAPH_FILE = '';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain('Local graph file name cannot be empty');
      }

      process.env.LOCAL_GRAPH_FILE = 'invalid.txt';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain('Local graph file must have .json extension');
      }

      process.env.LOCAL_GRAPH_FILE = 'path/to/file.json';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local graph file name cannot contain path separators'
        );
      }
    });

    it('should validate cache size', () => {
      process.env.LOCAL_CACHE_SIZE = '0';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain('Local cache size must be at least 1');
      }

      process.env.LOCAL_CACHE_SIZE = '200000';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local cache size cannot exceed 100,000 entries'
        );
      }
    });

    it('should validate persistence interval', () => {
      process.env.LOCAL_PERSISTENCE_INTERVAL = '500';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local persistence interval must be at least 1000ms'
        );
      }

      process.env.LOCAL_PERSISTENCE_INTERVAL = '4000000';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local persistence interval cannot exceed 3600000ms'
        );
      }
    });

    it('should validate backup interval when backup is enabled', () => {
      process.env.LOCAL_BACKUP_ENABLED = 'true';
      process.env.LOCAL_BACKUP_INTERVAL = '30000';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local backup interval must be at least 60000ms'
        );
      }

      process.env.LOCAL_BACKUP_INTERVAL = '90000000';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain(
          'Local backup interval cannot exceed 86400000ms'
        );
      }
    });

    it('should validate memory usage limits', () => {
      process.env.LOCAL_MAX_MEMORY_MB = '32';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain('Local max memory usage must be at least 64 MB');
      }

      process.env.LOCAL_MAX_MEMORY_MB = '10000';
      expect(() => loadConfig()).toThrow(ConfigurationError);

      try {
        loadConfig();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).cause?.message).toContain('Local max memory usage cannot exceed 8192 MB');
      }
    });

    it('should accept valid configuration', () => {
      process.env.LOCAL_EXECUTION_ENABLED = 'true';
      process.env.LOCAL_DATA_DIR = './data';
      process.env.LOCAL_GRAPH_FILE = 'graph.json';
      process.env.LOCAL_CACHE_SIZE = '1000';
      process.env.LOCAL_PERSISTENCE_INTERVAL = '30000';
      process.env.LOCAL_BACKUP_ENABLED = 'true';
      process.env.LOCAL_BACKUP_INTERVAL = '300000';
      process.env.LOCAL_MAX_MEMORY_MB = '512';

      expect(() => loadConfig()).not.toThrow();
    });
  });
});

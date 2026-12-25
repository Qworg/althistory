import express from 'express';
import helmet from 'helmet';
import { createServer } from 'http';
import type { Server } from 'http';
import { loadConfig, initializeDatabaseManager, getDatabaseManager } from '@/utils';
import { initializeSchema } from '@/utils/schema';
import { adoptUnattributedCloudData } from '@/utils/graphAttribution';
import { runCausalLinkIdMigration } from '@/services/CausalLinkIdMigration';
import { initializeContainer, cleanupContainer, getContainer } from '@/container';
import { apiRouter } from '@/api/routes';
import { StreamHandler, StreamSessionManager, getStreamTokenStore, STREAM_PATH, streamGraphExists } from '@/websocket';
import {
  errorHandler,
  notFoundHandler,
  requestLogger,
  requestTimeout,
  validateJsonRequest,
  injectContainer,
  authenticate,
  asRequestHandler,
  refuseUntrustedKeylessWrites,
} from '@/api/middleware';
import { errorBody, requestPath } from '@/api/errorResponse';
import { createCorsMiddleware } from '@/api/cors';
import { createHostAllowlist } from '@/api/hostAllowlist';

// Re-exported for callers that imported the adapter from the entrypoint.
export { asRequestHandler };

/**
 * How long shutdown may spend closing sockets and cleaning up before the
 * process is force-exited.
 */
export const SHUTDOWN_FORCE_EXIT_MS = 30000;

/** The least time a request that reads every record of a graph is given. */
const WHOLE_GRAPH_BUDGET_MS = 60000;

/** The part of `http.Server` the shutdown sequence needs (structural so a test
 * can drive the sequence without a real listener). */
export interface ShutdownServer {
  close(callback: () => void): ShutdownServer;
  closeIdleConnections(): void;
}

export interface ShutdownOptions {
  server: ShutdownServer;
  streamHandler?: Pick<StreamHandler, 'detach' | 'close'> | undefined;
  cleanup: () => Promise<void>;
  exit: (code: number) => void;
  forceExitMs?: number;
}

/**
 * Run the shutdown sequence in an order that cannot hang without a way out.
 *
 * 1. The force-exit timer is armed FIRST. Everything after it can block on work
 *    we do not control (`close()` waits for peers, `cleanup()` waits for the
 *    database), so arming it later would leave a hung shutdown with no timeout
 *    at all -- exactly the case the timer exists for.
 * 2. The upgrade listener is detached before anything is closed, so a late
 *    upgrade cannot arrive at a handler whose sessions are being torn down (and
 *    reserve a slot that nothing will ever release).
 * 3. Live sockets are terminated before `server.close()`, because an open
 *    WebSocket is a live connection and `close()` does not complete while one
 *    exists.
 */
export async function shutdownApplication(options: ShutdownOptions): Promise<void> {
  console.log('Shutting down gracefully...');

  const forceExitMs = options.forceExitMs ?? SHUTDOWN_FORCE_EXIT_MS;
  const forceExitTimer = setTimeout(() => {
    console.error(`Forced shutdown after ${forceExitMs}ms`);
    options.exit(1);
  }, forceExitMs);
  // The server keeps the process alive; the timer must not.
  forceExitTimer.unref();

  options.streamHandler?.detach();

  if (options.streamHandler) {
    try {
      await options.streamHandler.close();
    } catch (error) {
      console.error('Error closing WebSocket stream handler:', error);
    }
  }

  options.server.close(() => {
    void (async () => {
      let code = 0;
      try {
        // Cleanup service container (includes database connections and auth services)
        await options.cleanup();
        console.log('Application shut down successfully');
      } catch (error) {
        console.error('Error during shutdown:', error);
        code = 1;
      }
      clearTimeout(forceExitTimer);
      // Called outside the try: `exit` is not part of the work being cleaned up.
      options.exit(code);
    })();
  });

  // Drop idle keep-alive HTTP connections so `server.close()` can complete.
  options.server.closeIdleConnections();
}

/**
 * The JSON body parser the application mounts.
 *
 * Deliberately no `verify` hook: express.json already rejects a malformed body
 * as `entity.parse.failed`, which the error handler answers with 400. A hook
 * that re-parsed the body threw a plain Error instead, which body-parser
 * reports as `entity.verify.failed` and the handler turned into a 500 -- and
 * it ran on empty bodies too, so a bodiless JSON POST (`/graphs/:id/activate`)
 * also got a 500.
 */
export function createJsonBodyParser(): express.RequestHandler {
  return express.json({ limit: '10mb' });
}

/**
 * Main application class
 */
export interface ApplicationOptions {
  /**
   * How the process is terminated at the end of the shutdown sequence.
   *
   * Injectable so a test can drive the REAL `start()`/`shutdown()` path (which
   * is where the upgrade listener is attached and detached) without terminating
   * the test process. Defaults to `process.exit`.
   */
  exit?: (code: number) => void;
}

class Application {
  private app: express.Application;
  private config: ReturnType<typeof loadConfig>;
  private streamHandler: StreamHandler | undefined;
  private readonly exit: (code: number) => void;

  constructor(options: ApplicationOptions = {}) {
    this.app = express();
    this.config = loadConfig({ listens: true });
    this.exit = options.exit ?? ((code) => process.exit(code));
  }

  /**
   * Initialize the application
   */
  async initialize(): Promise<void> {
    try {
      // Log execution mode
      if (this.config.localExecution.enabled) {
        console.log('🚀 Starting application in LOCAL EXECUTION mode');
        console.log(`📁 Data directory: ${this.config.localExecution.dataDirectory}`);
        console.log(`💾 Graph file: ${this.config.localExecution.graphFile}`);
        console.log(`🧠 Max memory: ${this.config.localExecution.maxMemoryUsage}MB`);
      } else {
        console.log('🌐 Starting application in CLOUD mode');
        console.log(`📊 Neo4j: ${this.config.database.neo4j.uri}`);
        console.log(`🗄️  Redis: ${this.config.database.redis.host}:${this.config.database.redis.port}`);
      }

      // Initialize database manager
      const dbManager = initializeDatabaseManager(this.config.database);

      // Initialize service container (includes auth services)
      const container = initializeContainer(dbManager, this.config);
      await container.initialize();

      // Local mode runs on the file-backed store, which does not enforce the
      // Neo4j schema. Cloud mode must create its constraints and indexes at
      // startup, or the write path runs without the uniqueness guarantees it
      // assumes. Failing here is deliberate: a cloud process that cannot
      // create its schema should not accept writes.
      if (!this.config.localExecution.enabled) {
        await initializeSchema();
        await this.adoptLegacyCloudData(container);
        // Name the links that predate link ids, once, before any request.
        await runCausalLinkIdMigration(container);
        // Finish any live-store rebuild a stopped process left half done
        // (#87): its version head is committed, its live data may be half
        // deleted. One that fails again is logged and kept for the next start.
        await container.liveStoreSyncService.resumeInterrupted();
        // Say so where Neo4j and the version files are of different days (a
        // restore of only one of them). Not waited for: it changes nothing.
        void container.startLiveStoreCheck();
      }

      // Setup middleware
      this.setupMiddleware();

      // Setup routes
      this.setupRoutes();

      // Setup error handling
      this.setupErrorHandling();

      console.log('✅ Application initialized successfully');
    } catch (error) {
      console.error('❌ Failed to initialize application:', error);
      throw error;
    }
  }

  /**
   * Attribute cloud rows written before #59 to a graph, or say they cannot be.
   *
   * Before #59 nothing recorded which graph a stored row belonged to, so those
   * rows are invisible to the (now graph-scoped) reads. When the deployment knows
   * exactly one graph the attribution is unambiguous and happens here; otherwise
   * the counts and the command that fixes them are reported, so the rows are not
   * silently missing. Needs the graph metadata index, which is why it runs after
   * `container.initialize()`.
   */
  private async adoptLegacyCloudData(container: ReturnType<typeof initializeContainer>): Promise<void> {
    const session = getDatabaseManager().getNeo4jSession();
    try {
      // Deleted graphs too: rows that may be theirs are not another graph's.
      const graphs = await container.graphService.listGraphs({ limit: 1000, includeDeleted: true });
      await adoptUnattributedCloudData({
        session,
        knownGraphIds: graphs.graphs.map((graph) => graph.id),
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Setup Express middleware
   */
  private setupMiddleware(): void {
    // Behind a reverse proxy, req.ip is the proxy's address unless Express is
    // told to read X-Forwarded-For; the per-IP limits then share one bucket.
    this.app.set('trust proxy', this.config.trustProxy ?? false);

    // A local server answers only localhost, IP addresses and the names in
    // API_ALLOWED_HOSTS, so a page whose DNS name was rebound to this machine
    // cannot use its keyless routes: see `api/hostAllowlist.ts`.
    if (this.config.localExecution.enabled) {
      this.app.use(createHostAllowlist(process.env.API_ALLOWED_HOSTS));
    }

    // Security middleware
    this.app.use(
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'"],
            imgSrc: ["'self'", 'data:', 'https:'],
          },
        },
      })
    );

    // No CORS headers unless CORS_ORIGIN names origins (or, in development,
    // the Vite dev server's): see `api/cors.ts`.
    this.app.use(createCorsMiddleware(process.env.CORS_ORIGIN, this.config.nodeEnv));

    // Request processing middleware
    this.app.use(createJsonBodyParser());
    this.app.use(express.urlencoded({ extended: true, limit: '10mb' }));

    // Custom middleware (order matters!)
    this.app.use(injectContainer); // Must be first to inject container
    this.app.use(requestLogger);
    this.app.use(
      requestTimeout(this.config.performance.queryTimeoutMs, {
        '/api/ingest': this.config.performance.ingestTimeoutMs ?? 300000,
        // Filing a report is a few GitHub calls, each with its own 10 s deadline.
        '/api/feedback': 45000,
        // A merge, or its preview, reads two whole graphs. Never less than any other request gets.
        '/api/graphs/*/merge': Math.max(
          this.config.performance.mergeTimeoutMs ?? 60000,
          this.config.performance.queryTimeoutMs
        ),
        // Each reads every record of a graph at a version, a file apiece: thousands in a large graph.
        '/api/graphs/*/data': Math.max(WHOLE_GRAPH_BUDGET_MS, this.config.performance.queryTimeoutMs),
        '/api/graphs/*/divergence': Math.max(WHOLE_GRAPH_BUDGET_MS, this.config.performance.queryTimeoutMs),
        '/api/graphs/*/branch': Math.max(WHOLE_GRAPH_BUDGET_MS, this.config.performance.queryTimeoutMs),
        '/api/graphs/*/rollback': Math.max(WHOLE_GRAPH_BUDGET_MS, this.config.performance.queryTimeoutMs),
        // Only when its live store fell behind its versions, which it is then rebuilt from.
        '/api/graphs/*/restore': Math.max(WHOLE_GRAPH_BUDGET_MS, this.config.performance.queryTimeoutMs),
      })
    );
    this.app.use(validateJsonRequest);

    // Global authentication middleware - validates API keys on all routes
    // Note: Individual routes use requireAuth to enforce authentication.
    //
    // There is no global `rateLimit()`: each authenticated group mounts its
    // own after its `authenticate`, and a second one here would charge every
    // request twice. (One used to be mounted *before* this line, where no key
    // was known yet, so it never limited anything.) Failed key attempts are
    // throttled per client by `authenticate` itself.
    this.app.use(asRequestHandler(authenticate));

    // A keyless write that may come from a page on an untrusted origin is
    // refused, whatever the route: CORS hides answers, it does not stop a
    // simple POST being sent (#70). See `api/cors.ts`.
    this.app.use(refuseUntrustedKeylessWrites);
  }

  /**
   * Setup application routes
   */
  private setupRoutes(): void {
    // Health check endpoint (before API routes for monitoring)
    this.app.get('/health', async (req, res) => {
      try {
        const container = req.container;
        const health = await container.getHealthStatus();

        res.status(health.status === 'healthy' ? 200 : 503).json({
          ...health,
          uptime: process.uptime(),
          memory: process.memoryUsage(),
          version: '1.0.0',
        });
      } catch (error) {
        // The status a monitor reads, in the error envelope every route has (#116).
        console.error('Health check failed:', error);
        res.status(503).json({
          status: 'unhealthy',
          ...errorBody(
            { path: requestPath(req), requestId: req.requestId },
            'HEALTH_CHECK_FAILED',
            'Health check failed'
          ),
        });
      }
    });

    // API routes
    this.app.use('/api', apiRouter);

    // Root endpoint
    this.app.get('/', (req, res) => {
      res.json({
        name: 'Hierarchical Temporal Graph System',
        version: '1.0.0',
        status: 'running',
        timestamp: new Date().toISOString(),
        api: '/api',
        health: '/health',
        environment: this.config.nodeEnv,
      });
    });
  }

  /**
   * Setup error handling
   */
  private setupErrorHandling(): void {
    // 404 handler (must be before error handler)
    this.app.use(notFoundHandler);

    // Global error handler (must be last)
    this.app.use(errorHandler);
  }

  /**
   * Start the server
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        // A raw `app.listen()` cannot host a WebSocket upgrade, so build the
        // HTTP server explicitly and attach the stream handler to its
        // `upgrade` event before listening.
        const server = createServer(this.app);
        const container = getContainer();
        const streamHandler = new StreamHandler({
          tokenStore: getStreamTokenStore(),
          sessionManager: new StreamSessionManager(),
          deps: {
            authService: container.authService,
            graphScopedRepositories: (graphId) => container.graphScopedRepositories(graphId),
            graphWriteVersioningService: container.graphWriteVersioningService,
            // The stream charges the same per-key budget as the HTTP routes, so
            // it is the same service instance they use.
            rateLimitService: container.rateLimitService,
            // A message's dates are read with the graph's world calendars, as the routes read them.
            graphCalendar: async (graphId) => (await container.graphRepository.findById(graphId))?.calendar,
            // A graph that is gone cannot be watched, nor one a copy is still filling (#47).
            graphExists: (graphId) => streamGraphExists(container.graphRepository, graphId),
          },
          // Every committed change to a graph, whoever made it, reaches the sockets watching it.
          feed: container.changeFeedService,
        });
        streamHandler.attach(server);
        this.streamHandler = streamHandler;

        server.listen(this.config.port, this.config.host, () => {
          console.log(`Server running on ${this.config.host}:${this.config.port}`);
          console.log(`Environment: ${this.config.nodeEnv}`);
          console.log(`API available at: http://localhost:${this.config.port}/api`);
          console.log(
            `WebSocket stream and live change feed available at: ws://localhost:${this.config.port}${STREAM_PATH}`
          );
          resolve();
        });

        // Graceful shutdown handling
        process.on('SIGTERM', () => this.shutdown(server));
        process.on('SIGINT', () => this.shutdown(server));
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Graceful shutdown
   */
  private async shutdown(server: Server): Promise<void> {
    // Taken before the first `await` so a second signal (SIGINT after SIGTERM)
    // cannot run the sequence twice.
    const streamHandler = this.streamHandler;
    this.streamHandler = undefined;

    await shutdownApplication({
      server,
      streamHandler,
      cleanup: cleanupContainer,
      exit: this.exit,
    });
  }
}

/**
 * Start the application
 */
async function main(): Promise<void> {
  try {
    const app = new Application();
    await app.initialize();
    await app.start();
  } catch (error) {
    console.error('Failed to start application:', error);
    process.exit(1);
  }
}

// Start the application if this file is run directly
if (require.main === module) {
  main();
}

export { Application };

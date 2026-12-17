const express = require("express");
const compression = require("compression");
const path = require("path");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const pinoHttp = require("pino-http");
const { env } = require("../config/env");
const { logger } = require("../shared/logger/logger");
const { notFoundHandler } = require("../shared/middleware/not-found");
const { errorHandler } = require("../shared/middleware/error-handler");
const { connectMongo } = require("../infrastructure/mongo/mongo-client");
const { connectPostgres } = require("../infrastructure/postgres/postgres-client");
const { redis } = require("../infrastructure/redis/redis-client");
const { mongoose } = require("../infrastructure/mongo/mongo-client");
const { postgresPool } = require("../infrastructure/postgres/postgres-client");
const { registerSwagger } = require("../api/swagger/register-swagger");
const { registerRoutes } = require("../api/register-routes");
const { registerWorkers } = require("../workers/register-workers");
const { registerCronJobs } = require("../infrastructure/cron/register-cron");
const { auditLog } = require("../shared/middleware/audit-log");
const { registerRealtimeSubscribers } = require("../infrastructure/realtime/register-realtime");
const { registerDomainHandlers } = require("../infrastructure/events/register-domain-handlers");
const { createMetricsMiddleware } = require("../infrastructure/observability/metrics");
const { RedisRateLimitStore } = require("../shared/middleware/redis-rate-limit-store");

function registerBackgroundServices() {
  const role = env.runtime.role;
  const roleAllows = (target) => role === "all" || role === target;
  if (env.runtime.enableWorkers && roleAllows("worker")) registerWorkers();
  if (env.runtime.enableCron && roleAllows("scheduler")) registerCronJobs();
  if (env.runtime.enableRealtimeSubscribers && (roleAllows("api") || roleAllows("realtime"))) {
    registerRealtimeSubscribers();
  }
  if (env.runtime.enableDomainHandlers && (roleAllows("api") || roleAllows("worker"))) {
    registerDomainHandlers();
  }
  logger.info({ role, runtime: env.runtime }, "Runtime process capabilities registered");
}

function requestLoggerOptions() {
  return {
    logger,
    // Request failures are logged once by the central error handler. Disabling
    // pino-http completion logs removes successful requests and duplicate 5xx logs.
    autoLogging: false,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url,
          remoteAddress: req.remoteAddress,
          organizationId: req.headers?.["x-organization-id"] || undefined,
        };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
      err(error) {
        return pinoHttp.stdSerializers.err(error);
      },
    },
    customLogLevel(req, res, error) {
      if (error || res.statusCode >= 500) return "error";
      if (res.statusCode >= 400) return "warn";
      return "info";
    },
    customSuccessMessage(req, res, responseTime) {
      const organization = req.headers?.["x-organization-id"];
      const context = [
        req.id !== undefined ? `#${req.id}` : null,
        req.ip ? `ip=${req.ip}` : null,
        organization ? `org=${organization}` : null,
      ].filter(Boolean).join(" ");
      return `${req.method} ${req.url} -> ${res.statusCode} (${Math.round(responseTime)}ms)${context ? ` [${context}]` : ""}`;
    },
    customErrorMessage(req, res, error) {
      return `${req.method} ${req.url} -> ${res.statusCode || 500}: ${error?.message || "request failed"}${req.id !== undefined ? ` [#${req.id}]` : ""}`;
    },
  };
}

function withHealthTimeout(promise, name, timeoutMs = 2000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${name} readiness check timed out`)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function createApp({ startBackgroundServices = true } = {}) {
  await Promise.all([
    connectMongo(),
    connectPostgres(),
    env.production ? redis.ping() : Promise.resolve(),
  ]);

  const app = express();

  app.disable("x-powered-by");
  app.set("etag", "strong");
  app.set("trust proxy", 1);

  app.use(pinoHttp(requestLoggerOptions()));
  app.use(helmet());
  // Compress JSON/HTML responses for slow mobile networks. Small responses
  // are left untouched by the 1 KB threshold to avoid CPU overhead.
  app.use(compression({ threshold: 1024, level: 6 }));
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/")) {
      // Authenticated/mutating APIs must remain fresh. Public metadata GETs
      // can use ETag revalidation, which avoids retransmitting unchanged JSON.
        const cacheableMetadata = req.method === "GET" && req.path.startsWith("/api/v1/meta/dropdowns/");
      if (cacheableMetadata) {
        res.set("Cache-Control", "private, max-age=300, stale-while-revalidate=60");
      } else {
        delete req.headers["if-none-match"];
        delete req.headers["if-modified-since"];
        res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.set("Pragma", "no-cache");
        res.set("Expires", "0");
        res.set("Surrogate-Control", "no-store");
      }
    }
    next();
  });
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || env.cors.origin === "*" || env.cors.origin.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error("Origin is not allowed by CORS"));
      },
      credentials: true,
      exposedHeaders: [
        "X-Selected-Organization-Id",
        "X-Organization-Context-Changed",
      ],
    })
  );

  require("../infrastructure/observability/public-monitor").registerPublicMonitor(app, { postgresPool, mongoose, redis });

  app.use(rateLimit({
    windowMs: 60 * 1000,
    max: env.production ? 300 : 3000,
    standardHeaders: true,
    legacyHeaders: false,
    store: new RedisRateLimitStore({ prefix: "rate:api:", windowMs: 60 * 1000 }),
    skip: (req) => req.path === "/health" || req.path === "/live" || req.path === "/ready",
  }));

  app.use(
    express.json({
      limit: env.upload.jsonBodyLimit,
      verify: (req, res, buffer) => {
        req.rawBody = buffer;
      },
    })
  );

  app.use(express.urlencoded({ extended: true, limit: env.upload.jsonBodyLimit }));

  app.get("/", (req, res) => {
    res.status(200).json({
      success: true,
      service: env.appName,
      message: "Sam Global Backend Running Successfully 🚀",
      status: "ok",
    });
  });

  app.get("/health", (req, res) => {
    res.json({ success: true, service: env.appName, status: "ok" });
  });

  app.get("/live", (req, res) => {
    res.json({ success: true, service: env.appName, status: "alive" });
  });

  app.get("/ready", async (req, res) => {
    const checks = await Promise.allSettled([
      withHealthTimeout(postgresPool.query("SELECT 1"), "PostgreSQL"),
      mongoose.connection.readyState === 1
        ? Promise.resolve()
        : Promise.reject(new Error("MongoDB is not connected")),
      withHealthTimeout(redis.ping(), "Redis"),
    ]);
    const names = ["postgres", "mongo", "redis"];
    const dependencies = Object.fromEntries(checks.map((result, index) => [
      names[index], result.status === "fulfilled" ? "ok" : "unavailable",
    ]));
    const ready = checks.every((result) => result.status === "fulfilled");
    const memoryUsage = process.memoryUsage();
    res.status(ready ? 200 : 503).json({
      success: ready,
      service: env.appName,
      status: ready ? "ready" : "not_ready",
      role: env.runtime.role,
      dependencies,
      ...(env.runtime.exposeOperationalDetails
        ? {
            capacity: {
              postgres: {
                total: postgresPool.totalCount,
                idle: postgresPool.idleCount,
                waiting: postgresPool.waitingCount,
                max: env.postgres.poolMax,
              },
              process: {
                uptimeSeconds: Math.floor(process.uptime()),
                rssBytes: memoryUsage.rss,
                heapUsedBytes: memoryUsage.heapUsed,
              },
            },
          }
        : {}),
    });
  });

  // Production uploads must use private/object storage. Do not accidentally
  // expose files left on an application instance by an older deployment.
  if (!env.production) {
    app.use("/uploads", express.static(path.resolve(__dirname, "../../uploads")));
  }
  app.use(auditLog);
  app.use(createMetricsMiddleware());

  registerSwagger(app);
  registerRoutes(app);
  if (startBackgroundServices) registerBackgroundServices();

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp, registerBackgroundServices, requestLoggerOptions };

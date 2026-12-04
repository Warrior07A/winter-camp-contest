import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";
import { HttpError } from "./http-error.js";
import { logger } from "./logger.js";
import { listTypeConfigs } from "./fields.js";
import { query } from "./db/index.js";
import { extractionQueue } from "./queue.js";
import {
  addVersion,
  createDocument,
  getDocumentDetail,
  getProgress,
  getRunHistory,
  listDocuments,
  retryExtraction,
} from "./services/documents.js";
import { resetReview, reviewValue } from "./services/reviews.js";

const log = logger("http");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    const isPdf = file.mimetype === "application/pdf" || /\.pdf$/i.test(file.originalname);
    if (!isPdf) {
      callback(new HttpError(400, "Only PDF files are accepted."));
      return;
    }
    callback(null, true);
  },
});

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

function asyncRoute(handler: Handler) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

export function createApp() {
  const app = express();

  const allowedOrigins = new Set([
    env.webOrigin,
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:3000",
  ]);

  app.disable("x-powered-by");
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) callback(null, true);
        else callback(null, false);
      },
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
    })
  );
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", async (_req, res) => {
    let database = "down";
    let redis = "down";
    let queueCounts: unknown = null;
    try {
      await query("select 1");
      database = "up";
    } catch (error) {
      log.error(`health db: ${(error as Error).message}`);
    }
    try {
      queueCounts = await extractionQueue.getJobCounts("waiting", "active", "delayed", "failed", "completed");
      redis = "up";
    } catch (error) {
      log.warn(`health redis: ${(error as Error).message}`);
    }
    res.status(database === "up" ? 200 : 503).json({
      ok: database === "up",
      database,
      redis,
      queue: queueCounts,
      model: env.groqModel,
      time: new Date().toISOString(),
    });
  });

  app.get("/api/document-types", (_req, res) => {
    res.json({
      types: listTypeConfigs().map((type) => ({
        type: type.type,
        label: type.label,
        fields: type.fields.map(({ key, label, description }) => ({ key, label, description })),
      })),
    });
  });

  app.get(
    "/api/documents",
    asyncRoute(async (_req, res) => {
      res.json({ documents: await listDocuments() });
    })
  );

  app.post(
    "/api/documents",
    upload.single("file"),
    asyncRoute(async (req, res) => {
      const result = await createDocument(req);
      log.info(`queued new document ${result.documentId} (v1)`);
      res.status(201).json(result);
    })
  );

  app.get(
    "/api/documents/:id/runs",
    asyncRoute(async (req, res) => {
      const versionId = typeof req.query.version === "string" ? req.query.version : undefined;
      res.json(await getRunHistory(req.params.id!, versionId));
    })
  );

  app.get(
    "/api/documents/:id/progress",
    asyncRoute(async (req, res) => {
      const versionId = typeof req.query.version === "string" ? req.query.version : undefined;
      res.json(await getProgress(req.params.id!, versionId));
    })
  );

  app.get(
    "/api/documents/:id",
    asyncRoute(async (req, res) => {
      const versionId = typeof req.query.version === "string" ? req.query.version : undefined;
      res.json(await getDocumentDetail(req.params.id!, versionId));
    })
  );

  app.post(
    "/api/documents/:id/versions",
    upload.single("file"),
    asyncRoute(async (req, res) => {
      const result = await addVersion(req);
      log.info(`queued v${result.versionNumber} for document ${result.documentId}`);
      res.status(202).json(result);
    })
  );

  app.post(
    "/api/documents/:id/retry",
    asyncRoute(async (req, res) => {
      const versionId =
        typeof req.body?.versionId === "string"
          ? req.body.versionId
          : typeof req.query.version === "string"
            ? req.query.version
            : undefined;
      const result = await retryExtraction(req.params.id!, versionId);
      log.info(`retry requested for document ${req.params.id} version ${result.versionId}`);
      res.json(result);
    })
  );

  app.post(
    "/api/values/:id/review",
    asyncRoute(async (req, res) => {
      const rawAction = req.body?.action;
      let action: "approve" | "correct";
      if (rawAction === "approve" || rawAction === "approved") action = "approve";
      else if (rawAction === "correct" || rawAction === "corrected") action = "correct";
      else throw new HttpError(400, 'action must be "approve" or "correct".');

      const result = await reviewValue(req.params.id!, {
        action,
        value: req.body?.value ?? req.body?.correctedValue ?? null,
        note: req.body?.note ?? null,
        reviewer: req.body?.reviewer ?? null,
      });
      res.json(result);
    })
  );

  app.delete(
    "/api/values/:id/review",
    asyncRoute(async (req, res) => {
      res.json(await resetReview(req.params.id!));
    })
  );

  const webDist = env.webDistDir;
  const indexPath = path.join(webDist, "index.html");
  if (fs.existsSync(indexPath)) {
    app.use(express.static(webDist));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api/")) return next();
      res.sendFile(indexPath);
    });
  }

  app.use((req, _res, next) => {
    next(new HttpError(404, `No route for ${req.method} ${req.path}`));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof multer.MulterError) {
      const message =
        error.code === "LIMIT_FILE_SIZE" ? "The PDF is larger than the 25 MB limit." : error.message;
      res.status(400).json({ error: message, code: error.code });
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message, details: error.details });
      return;
    }
    if (error instanceof SyntaxError && "body" in error) {
      res.status(400).json({ error: "Invalid JSON in request body." });
      return;
    }
    const message = error instanceof Error ? error.message : "Unexpected error";
    log.error(`unhandled: ${message}`);
    res.status(500).json({
      error: env.nodeEnv === "production" ? "Internal server error." : message,
    });
  });

  return app;
}

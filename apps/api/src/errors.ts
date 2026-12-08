import type { ErrorRequestHandler, RequestHandler } from "express";

/** An error with an HTTP status and a stable machine-readable code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const notFound: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, "not_found", `No route for ${req.method} ${req.path}`));
};

/** Every error leaves the API as `{ error: { code, message } }`. */
export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  // body-parser errors carry a status and a type
  const e = err as { status?: number; type?: string; message?: string };
  if (typeof e.status === "number" && e.status >= 400 && e.status < 500) {
    res
      .status(e.status)
      .json({ error: { code: e.type ?? "bad_request", message: e.message ?? "Bad request" } });
    return;
  }
  console.error("unhandled error:", err);
  res.status(500).json({ error: { code: "internal", message: "Internal server error" } });
};

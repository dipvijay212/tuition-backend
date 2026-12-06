import "./dns.js";
import { env } from "./env.js";
import app from "./app.js";
import { warmPool } from "./db/pool.js";
import { purgeExpiredSessions } from "./auth/sessions.js";
import { scheduleFeeJob } from "./jobs/fee-reminders.js";

// Vercel invokes the default-exported Express app as a serverless function;
// only bind a port and background timers when running as a standalone server.
if (!process.env.VERCEL) {
  app.listen(env.port, () => console.log(`[api] listening on http://localhost:${env.port}`));
  void warmPool();

  // Housekeeping: drop expired sessions/link tokens every 6 hours.
  setInterval(() => purgeExpiredSessions().catch((e) => console.error("[api] purge failed", e)), 6 * 60 * 60 * 1000).unref();

  // Fee reminders + late fees (idempotent; also callable via POST /cron/fee-reminders).
  scheduleFeeJob();
}

export default app;

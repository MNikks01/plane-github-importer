import { pino } from 'pino';
import { trace } from '@opentelemetry/api';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'plane-github-importer' },
  redact: ['req.headers.authorization', 'req.headers["x-api-key"]', 'token', 'apiKey'],
  // Correlate every log line with the active trace, if any.
  mixin() {
    const ctx = trace.getActiveSpan()?.spanContext();
    return ctx ? { trace_id: ctx.traceId, span_id: ctx.spanId } : {};
  },
});

export type Logger = typeof logger;

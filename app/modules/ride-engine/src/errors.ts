import { ENGINE_ERROR_CODES, type EngineErrorCode } from './RideEngine.types';

/** A rejected engine call: `code` is a PHASE2_PLAN §1.4 code, `details` the structured context (e.g. `permission`). */
export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: EngineErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.details = details;
  }
}

const DETAILS_MARKER = '\n@details ';
const CAUSED_BY = '→ Caused by: ';

function isCode(c: unknown): c is EngineErrorCode {
  return typeof c === 'string' && (ENGINE_ERROR_CODES as readonly string[]).includes(c);
}

/**
 * Converts what the native module rejected with into an [EngineError]. Expo keeps the Kotlin `CodedException.code`
 * and wraps the message as `Call to function 'RideEngine.x' has been rejected.\n→ Caused by: <message>`; the engine
 * appends structured details after `\n@details `.
 */
export function toEngineError(e: unknown): EngineError {
  if (e instanceof EngineError) return e;
  const raw = typeof e === 'object' && e !== null ? (e as { code?: unknown; message?: unknown }) : {};
  const code: EngineErrorCode = isCode(raw.code) ? raw.code : 'INTERNAL';
  let message = typeof raw.message === 'string' ? raw.message : String(e);
  const caused = message.lastIndexOf(CAUSED_BY);
  if (caused >= 0) message = message.slice(caused + CAUSED_BY.length);
  let details: Record<string, unknown> = {};
  const at = message.indexOf(DETAILS_MARKER);
  if (at >= 0) {
    try {
      const parsed: unknown = JSON.parse(message.slice(at + DETAILS_MARKER.length));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) details = parsed as Record<string, unknown>;
    } catch {
      // Malformed details: keep the message only.
    }
    message = message.slice(0, at);
  }
  return new EngineError(code, message, details);
}

/** `error.code` of a rejected engine promise, or null. */
export function engineErrorCode(e: unknown): EngineErrorCode | null {
  if (typeof e !== 'object' || e === null || !('code' in e)) return null;
  const code = e.code;
  return isCode(code) ? code : null;
}

/** True when [e] is an engine error (with [code], when given). */
export function isEngineError(e: unknown, code?: EngineErrorCode): e is EngineError {
  const c = engineErrorCode(e);
  return c !== null && (code === undefined || c === code);
}

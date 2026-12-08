export class ClipError extends Error {
  constructor(code, message, { candidates, details } = {}) {
    super(message);
    this.name = 'ClipError';
    this.code = code;
    this.candidates = candidates;
    this.details = details;
  }

  toJSON() {
    const payload = { code: this.code, message: this.message };
    if (this.candidates !== undefined) payload.candidates = this.candidates;
    if (this.details !== undefined) payload.details = this.details;
    return payload;
  }
}

export function errorPayload(error) {
  if (error instanceof ClipError) return { ok: false, error: error.toJSON() };
  return { ok: false, error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) } };
}

export function safeMessage(value) {
  if (value instanceof Error) return value.message;
  return String(value);
}

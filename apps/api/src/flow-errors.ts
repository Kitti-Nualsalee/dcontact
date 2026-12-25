import { HttpException } from '@nestjs/common';
import type { FlowDiagnostic } from '@d-contact/flow-engine';

/** #1201: a flow authoring failure with the HTTP status and the stable code the Console translates. */
export type FlowErrorCode =
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'REVISION_CONFLICT'
  | 'NAME_TAKEN'
  | 'DRAFT_EXISTS'
  | 'NO_DRAFT'
  | 'NOT_PUBLISHABLE'
  | 'NOT_PUBLISHED'
  | 'FAMILY_MISMATCH'
  // #1372 6e a subflow is called by flows, never bound to an entry point
  | 'SUBFLOW_NOT_BINDABLE'
  // #1248: the voice settings of the tenant are being changed or read right now; trying again works
  | 'CONFIG_BUSY'
  // #1214: business hours and closures
  | 'IN_USE'
  | 'LIMIT_REACHED'
  // #1248: voice prompt files
  | 'AUDIO_INVALID'
  | 'AUDIO_TOO_LONG'
  | 'STORAGE_UNAVAILABLE';

const STATUS: Record<FlowErrorCode, number> = {
  VALIDATION_FAILED: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  REVISION_CONFLICT: 409,
  NAME_TAKEN: 409,
  DRAFT_EXISTS: 409,
  NO_DRAFT: 409,
  NOT_PUBLISHABLE: 422,
  NOT_PUBLISHED: 409,
  FAMILY_MISMATCH: 422,
  SUBFLOW_NOT_BINDABLE: 422,
  CONFIG_BUSY: 409,
  IN_USE: 409,
  LIMIT_REACHED: 409,
  AUDIO_INVALID: 422,
  AUDIO_TOO_LONG: 422,
  STORAGE_UNAVAILABLE: 503,
};

export class FlowError extends Error {
  readonly status: number;
  constructor(
    readonly code: FlowErrorCode,
    readonly detail: { field?: string; diagnostics?: readonly FlowDiagnostic[] } = {},
  ) {
    super(code);
    this.status = STATUS[code];
  }
}

export async function flowMapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof FlowError)) throw error;
    throw new HttpException(
      {
        code: error.code,
        ...(error.detail.field ? { field: error.detail.field } : {}),
        ...(error.detail.diagnostics ? { diagnostics: error.detail.diagnostics } : {}),
      },
      error.status,
    );
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function flowUuid(value: unknown, field = 'id'): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new FlowError('NOT_FOUND', { field });
  return value.toLowerCase();
}

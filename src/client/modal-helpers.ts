/**
 * Browser-safe re-exported constants, types, and preview-ID guard for
 * `@miorin/dsh-session-distill`.
 *
 * @module @miorin/dsh-session-distill/client/modal-helpers
 */

import type {
  DistillCreateResponse,
  DistillLevel,
  DistillPreviewSessionResponse,
} from '../lib/distill-protocol.js'

export const DISTILL_PREVIEW_PATH = '/api/dsh-session-distill/preview'
export const DISTILL_PREVIEW_SESSION_PATH = '/api/dsh-session-distill/preview-session'
export const DISTILL_CREATE_PATH = '/api/dsh-session-distill/create'

const DISTILL_PREVIEW_ID_RE = /^session-00000000-0000-4000-8000-d1571110[0-9a-f]{4}$/

/** Whether `value` belongs to the ephemeral distill preview session ID pool. */
export function isDistillPreviewSessionId(value: string): boolean {
  return DISTILL_PREVIEW_ID_RE.test(value)
}

export type { DistillCreateResponse, DistillLevel, DistillPreviewSessionResponse }

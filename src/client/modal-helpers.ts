/**
 * Small re-exported constants/types keeping the browser modal self-contained.
 *
 * @module @miorin/dsh-session-distill/client/modal-helpers
 */

import type { DistillCreateResponse, DistillLevel, DistillPreviewRole } from '../lib/distill-protocol.js'

export const DISTILL_PREVIEW_PATH = '/api/dsh-session-distill/preview'
export const DISTILL_CREATE_PATH = '/api/dsh-session-distill/create'

export type { DistillCreateResponse, DistillLevel }
export type DistillPreviewItemRoleOrFallback = DistillPreviewRole

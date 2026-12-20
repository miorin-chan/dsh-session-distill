/**
 * Capture-phase read-only event guard for the embedded native preview inside
 * `@miorin/dsh-session-distill`.
 *
 * Allows text selection, scrolling, disclosure toggles, code copy buttons,
 * file/image previews, and `TodoPanel` inspection while blocking mutating
 * reply actions (such as Fork, Rewind, Mention, and recursive Distill) and
 * any form/paste/drop edits.
 *
 * @module @miorin/dsh-session-distill/client/controls
 */

import type { HTMLAttributes, KeyboardEvent, SyntheticEvent } from 'react'

export const DISTILL_SAFE_ATTR = 'data-distill-safe'
export const SAFE = `[${DISTILL_SAFE_ATTR}]`
export const VOUCHED = `${SAFE}, ${SAFE} *`
const NATIVE_OWNER = '@deepseek-ai/'
const SELF = '@miorin/dsh-session-distill'
export const PLUGIN_ANCHOR = `[data-plugin]:not([data-plugin^="${NATIVE_OWNER}"], [data-plugin="${SELF}"])`
/** Host HOC/factory child re-entry returns DOM ownership from a wrapping third-party plugin back to DSH. */
export const HOST_REENTRY = `:is([data-slot-children], [data-slot-factory-children])[data-plugin^="${NATIVE_OWNER}"]`
const PLUGIN_BOUNDARY = `${PLUGIN_ANCHOR}, ${HOST_REENTRY}`

export const readingControls = [
  // Native message Copy button (first direct button in [data-clock]) and TurnUsagePanel dialog trigger;
  // excludes Fork (:not(:first-of-type)) and plugin buttons (inside anchors or portaled span wrappers).
  '[data-clock] > button:first-of-type',
  '[data-clock="end"] > span > span > button[aria-haspopup="dialog"]',
  '[data-question-reply] button',
  // Links, file links/mentions, compaction summaries, image previews and code actions.
  '[data-text-interaction-source] :is(a[href], button)',
  '[data-markdown-variant] :is(a[href], button)',
  '[data-message-attachments] button',
  '[data-code-block-banner] button',
  'button[data-compaction-seq]',
  // Deliverables diff/file cards and submitted plan cards.
  '[data-changed-files] button',
  '[data-presented-file] button',
  '[data-presented-files-row] button',
  'button[data-plan-card]',
  // History navigation, left turn progress rail, and collapsible tool/thinking rows.
  '[data-chat-history] > button',
  'nav button[data-index]',
  '[data-conversation-overscroll] + div > button:only-child',
  'button[data-turn-process]',
  'button[data-process-activity]',
  '[data-disclosure-row][aria-expanded]',
  '[data-disclosure-row] > button[aria-expanded]',
  '[data-testid="todo-panel"] :is(button, [role="button"])',
  'summary',
].join(', ')

export const control = 'button, [role="button"], a, [role="link"], [aria-haspopup], input, textarea, select, [contenteditable="true"], summary'

/** Open native popups/dialogs inside or above the stage that own Escape before the stage does. */
export const OPEN_LAYER = '[aria-haspopup][aria-expanded="true"], [popover], dialog, [role="dialog"]:not([data-distill-stage]), [aria-modal="true"], [data-menu-popup]'

export function inLayer(target: EventTarget | null): boolean {
  return elementOf(target)?.closest(OPEN_LAYER) != null
}

/** Native controls inside `.dsh-distill-native` that are visually and interactively disarmed. */
export const disallowedControls = `.dsh-distill-native :is(${control}):not(${readingControls}):not(${VOUCHED})`

function closestInside(element: Element, selector: string, root: Element): Element | null {
  const hit = element.closest(selector)
  return hit !== null && root.contains(hit) ? hit : null
}

function inThirdPartyPlugin(element: Element, root: Element): boolean {
  const hit = closestInside(element, PLUGIN_BOUNDARY, root)
  return hit !== null && hit.matches(PLUGIN_ANCHOR)
}

/**
 * Whether a control inside `.dsh-distill-native` may act.
 * Third-party plugin controls require `data-distill-safe`, while host children
 * re-entered inside a third-party HOC/factory wrapper remain native.
 */
export function allowed(element: Element, root: Element): boolean {
  if (closestInside(element, SAFE, root) !== null) return true
  if (inThirdPartyPlugin(element, root)) return false
  return element.matches(readingControls)
}

function block(event: SyntheticEvent): void {
  event.preventDefault()
  event.stopPropagation()
}

function elementOf(target: EventTarget | null): Element | null {
  return typeof (target as Partial<Element> | null)?.closest === 'function' ? target as Element : null
}

function canActivate(event: SyntheticEvent<HTMLDivElement>): boolean {
  const target = elementOf(event.target)
  if (target === null || !event.currentTarget.contains(target)) return false
  const found = closestInside(target, control, event.currentTarget)
  return found !== null && allowed(found, event.currentTarget)
}

function guardActivation(event: SyntheticEvent<HTMLDivElement>): void {
  if (!canActivate(event)) block(event)
}

function guardPress(event: SyntheticEvent<HTMLDivElement>): void {
  if (!canActivate(event)) event.stopPropagation()
}

function guardKey(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key === 'Escape' || event.key === 'Tab') return
  if (event.metaKey || event.ctrlKey) {
    if (!['a', 'c', 'f'].includes(event.key.toLowerCase())) block(event)
    return
  }
  if (['Enter', ' ', 'ContextMenu'].includes(event.key) || (event.key === 'F10' && event.shiftKey)) {
    guardActivation(event)
    return
  }
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Shift'].includes(event.key)) {
    block(event)
  }
}

export const distillPreviewEvents: HTMLAttributes<HTMLDivElement> = {
  onPointerDownCapture: guardPress,
  onMouseDownCapture: guardPress,
  onClickCapture: guardActivation,
  onDoubleClickCapture: block,
  onAuxClickCapture: guardActivation,
  onContextMenuCapture: guardActivation,
  onKeyDownCapture: guardKey,
  onBeforeInputCapture: block,
  onPasteCapture: block,
  onCutCapture: block,
  onDragEnterCapture: block,
  onDragOverCapture: block,
  onDropCapture: block,
  onSubmitCapture: block,
}

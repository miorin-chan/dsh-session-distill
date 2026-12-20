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
const VOUCHED = `${SAFE}, ${SAFE} *`
const NATIVE_OWNER = '@deepseek-ai/'
const SELF = '@miorin/dsh-session-distill'
export const PLUGIN_ANCHOR = `[data-plugin]:not([data-plugin^="${NATIVE_OWNER}"], [data-plugin="${SELF}"])`

export const readingControls = [
  '[data-text-interaction-source] :is(a[href], button)',
  '[data-message-attachments] button',
  '[data-code-block-banner] button',
  'button[data-compaction-seq]',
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

/** Controls inside `.dsh-distill-native` that are visually and interactively disarmed. */
export const disallowedControls = [
  `.dsh-distill-native :is(${control}):not(${readingControls}):not(${VOUCHED})`,
  `.dsh-distill-native ${PLUGIN_ANCHOR} :is(${control}):not(${VOUCHED})`,
].join(', ')

function allowed(element: Element, root: Element): boolean {
  if (element.closest(SAFE) !== null) return true
  for (let node: Element | null = element; node !== null && node !== root; node = node.parentElement) {
    if (node.matches(PLUGIN_ANCHOR)) return false
  }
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
  const found = target.closest(control)
  return found !== null && event.currentTarget.contains(found) && allowed(found, event.currentTarget)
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

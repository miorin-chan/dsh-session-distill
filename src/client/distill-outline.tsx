/**
 * Collapsible two-level turn & item selection outline panel for
 * `@miorin/dsh-session-distill`.
 *
 * Lets users skip arbitrary completed turns or expand any turn to toggle
 * individual inputs, reasoning blocks, tools, and assistant replies while
 * keeping un-overridden items aligned with the active detail tier.
 *
 * @module @miorin/dsh-session-distill/client/distill-outline
 */

import {
  Button,
  Checkbox,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronsUpDownOutlineRegular,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  effectiveItemDisposition,
  type DistillInputBadge,
  type DistillItemPreview,
  type DistillLevel,
  type DistillOverrideDisposition,
  type DistillPreviewResponse,
  type DistillTurnPreview,
} from '../lib/distill-protocol.js'
import type { DistillLabelKey, DistillT } from './locales.js'

const INPUT_BADGE_KEYS: Readonly<Record<DistillInputBadge, DistillLabelKey>> = {
  user: 'itemKindPrompt',
  reply: 'itemKindReply',
  approval: 'itemKindApproval',
  reference: 'itemKindReference',
  relay: 'itemKindRelay',
  compaction: 'itemKindCompaction',
  instructions: 'itemKindInstructions',
  notice: 'itemKindNotice',
  context: 'itemKindContext',
}

function itemKindLabel(item: DistillItemPreview, t: DistillT): string {
  switch (item.kind) {
    case 'input': return t(INPUT_BADGE_KEYS[item.badge])
    case 'reasoning': return t('itemKindReasoning')
    case 'tool': return t(item.tone === 'interactive' ? 'itemKindInteractive' : 'itemKindTool')
    case 'assistant': return t(item.closing ? 'itemKindAssistant' : 'itemKindCommentary')
  }
}

function estimateTurnDisplayTokens(
  turn: DistillTurnPreview,
  turnIncluded: boolean,
  level: DistillLevel,
  overrides: Readonly<Record<string, DistillOverrideDisposition>>,
): number {
  if (!turnIncluded) return 0
  const items = turn.items ?? []
  const hasTurnOverride = items.some(item => overrides[item.id] !== undefined)
  if (!hasTurnOverride) return turn.tiers[level].tokens
  let keptTokens = 0
  let foldedCount = 0
  for (const item of items) {
    const disp = effectiveItemDisposition(item, level, overrides)
    if (disp === 'keep') keptTokens += item.tokens
    else if (disp === 'fold') foldedCount += 1
  }
  if (foldedCount > 0) keptTokens += 6 + foldedCount * 4
  return Math.min(turn.sourceTokens, keptTokens)
}

export interface DistillOutlinePanelProps {
  readonly preview: DistillPreviewResponse
  readonly level: DistillLevel
  readonly includedTurns: ReadonlySet<number>
  readonly effectiveTurnSet: ReadonlySet<number>
  readonly itemOverrides: Readonly<Record<string, DistillOverrideDisposition>>
  readonly expandedTurns: ReadonlySet<number>
  readonly hasManualChanges: boolean
  readonly disabled: boolean
  readonly t: DistillT
  readonly onToggleTurn: (turn: DistillTurnPreview) => void
  readonly onToggleItem: (turn: DistillTurnPreview, item: DistillItemPreview) => void
  readonly onToggleExpand: (turnNumber: number) => void
  readonly onToggleExpandAll: () => void
  readonly onSelectAll: () => void
  readonly onClearAll: () => void
  readonly onReset: () => void
  readonly onClose: () => void
}

export function DistillOutlinePanel({
  preview,
  level,
  includedTurns,
  effectiveTurnSet,
  itemOverrides,
  expandedTurns,
  hasManualChanges,
  disabled,
  t,
  onToggleTurn,
  onToggleItem,
  onToggleExpand,
  onToggleExpandAll,
  onSelectAll,
  onClearAll,
  onReset,
  onClose,
}: DistillOutlinePanelProps) {
  const expandableTurns = preview.turns.filter(turn => (turn.items?.length ?? 0) > 0)
  const allExpanded = expandableTurns.length > 0 && expandableTurns.every(turn => expandedTurns.has(turn.turn))

  return (
    <aside
      className="dsh-distill-outline"
      data-distill-outline=""
      aria-label={t('itemsPanelTitle')}
    >
      <div className="dsh-distill-outline-header">
        <div className="dsh-distill-outline-heading">
          <span className="dsh-distill-outline-title">{t('itemsPanelTitle')}</span>
          <span className="dsh-distill-outline-count">
            {t('itemsPanelSummary', { turns: effectiveTurnSet.size, total: preview.totalTurns })}
          </span>
        </div>
        <div className="dsh-distill-outline-head-actions">
          {expandableTurns.length > 0 ? (
            <Tooltip label={allExpanded ? t('collapseAllTurns') : t('expandAllTurns')} side="bottom">
              <Button
                className="dsh-distill-outline-icon-btn"
                size="sm"
                variant="ghost"
                disabled={disabled}
                data-distill-expand-all=""
                aria-label={allExpanded ? t('collapseAllTurns') : t('expandAllTurns')}
                onClick={onToggleExpandAll}
              >
                <IconChevronsUpDownOutlineRegular size={14} />
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip label={t('hideItemsPanel')} side="bottom">
            <Button
              className="dsh-distill-outline-icon-btn"
              size="sm"
              variant="ghost"
              disabled={disabled}
              data-distill-outline-close=""
              aria-label={t('hideItemsPanel')}
              onClick={onClose}
            >
              <IconChevronLeftOutlineRegular size={14} />
            </Button>
          </Tooltip>
        </div>
      </div>

      <div className="dsh-distill-outline-toolbar">
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || effectiveTurnSet.size === preview.totalTurns}
          data-distill-select-all=""
          onClick={onSelectAll}
        >
          {t('selectAllTurns')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || includedTurns.size === 0}
          data-distill-clear-all=""
          onClick={onClearAll}
        >
          {t('clearAllTurns')}
        </Button>
        {hasManualChanges ? (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            data-distill-reset-selection=""
            onClick={onReset}
          >
            {t('resetSelection')}
          </Button>
        ) : null}
      </div>

      <div className="dsh-distill-outline-list">
        {preview.turns.map(turn => {
          const items = turn.items ?? []
          const turnIncluded = effectiveTurnSet.has(turn.turn)
          const hasItems = items.length > 0
          const expanded = hasItems && expandedTurns.has(turn.turn)
          const turnTokens = estimateTurnDisplayTokens(turn, turnIncluded, level, itemOverrides)
          const promptLabel = turn.promptExcerpt === '(attachment)' ? t('itemAttachment') : turn.promptExcerpt

          return (
            <div
              key={turn.turn}
              className="dsh-distill-turn-group"
              data-distill-turn={turn.turn}
              data-distill-turn-included={turnIncluded ? 'true' : 'false'}
            >
              <div className="dsh-distill-turn-row">
                <Checkbox
                  className="dsh-distill-turn-check"
                  checked={turnIncluded}
                  disabled={disabled}
                  label={t('turnShort', { turn: turn.turn })}
                  onChange={() => onToggleTurn(turn)}
                />
                {hasItems ? (
                  <button
                    type="button"
                    className="dsh-distill-turn-expand"
                    aria-expanded={expanded}
                    data-distill-turn-toggle={turn.turn}
                    onClick={() => onToggleExpand(turn.turn)}
                  >
                    <span className="dsh-distill-turn-excerpt" title={promptLabel}>
                      {promptLabel}
                    </span>
                    <span className="dsh-distill-turn-tokens">{`~${turnTokens}`}</span>
                    <span className={`dsh-distill-turn-chevron${expanded ? ' is-open' : ''}`} aria-hidden="true">
                      <IconChevronRightOutlineRegular size={12} />
                    </span>
                  </button>
                ) : (
                  <div className="dsh-distill-turn-static">
                    <span className="dsh-distill-turn-excerpt" title={promptLabel}>
                      {promptLabel}
                    </span>
                    <span className="dsh-distill-turn-tokens">{`~${turnTokens}`}</span>
                  </div>
                )}
              </div>

              {expanded ? (
                <div className="dsh-distill-turn-items">
                  {items.map(item => {
                    const disp = effectiveItemDisposition(item, level, itemOverrides)
                    const checked = turnIncluded && disp === 'keep'
                    const displayLabel = item.label === '(attachment)' ? t('itemAttachment') : item.label
                    const isProblemTool = item.kind === 'tool' && item.tone === 'problem'

                    return (
                      <div
                        key={item.id}
                        className="dsh-distill-item-row"
                        data-distill-item={item.id}
                        data-distill-disposition={turnIncluded ? disp : 'drop'}
                      >
                        <Checkbox
                          className="dsh-distill-item-check"
                          checked={checked}
                          disabled={disabled}
                          label={displayLabel}
                          title={displayLabel}
                          onChange={() => onToggleItem(turn, item)}
                        />
                        <div className="dsh-distill-item-meta">
                          {turnIncluded && disp === 'fold' ? (
                            <Tag tone="neutral">{t('itemStateFolded')}</Tag>
                          ) : isProblemTool ? (
                            <span className="dsh-distill-item-warn">{t('itemStateFailed')}</span>
                          ) : (
                            <span className="dsh-distill-item-kind">{itemKindLabel(item, t)}</span>
                          )}
                          <span className="dsh-distill-item-tokens">{`~${item.tokens}`}</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </aside>
  )
}

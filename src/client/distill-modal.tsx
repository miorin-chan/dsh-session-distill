/**
 * Native preview and export modal for `@miorin/dsh-session-distill`.
 *
 * Uses DSH primitives (`Modal`, `SegmentedControl`, `Menu`, `Input`, `Button`,
 * `StateDot`, `Toast`) and semantic `--dsw-alias-*` tokens.
 *
 * @module @miorin/dsh-session-distill/client/distill-modal
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  Input,
  Menu,
  Modal,
  SegmentedControl,
  StateDot,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  type DistillCreateResponse,
  type DistillLevel,
  type DistillPreviewItemRoleOrFallback,
} from './modal-helpers.js'
import type { DistillPreviewResponse, DistillTurnPreviewItem } from '../lib/distill-protocol.js'
import type { DistillT } from './locales.js'

export interface DistillModalRequest {
  readonly sessionId: string
  readonly anchorMessageId?: string
  readonly workspaceId?: string
}

export interface DistillModalProps {
  readonly request: DistillModalRequest
  readonly locale: string
  readonly t: DistillT
  readonly onClose: () => void
  readonly onCreated: (result: DistillCreateResponse) => Promise<void> | void
}

function tierLabelOf(level: DistillLevel, t: DistillT): string {
  if (level === 'outline') return t('tierOutline')
  if (level === 'summary') return t('tierSummary')
  return t('tierDetailed')
}

function tierDescOf(level: DistillLevel, t: DistillT): string {
  if (level === 'outline') return t('tierDescOutline')
  if (level === 'summary') return t('tierDescSummary')
  return t('tierDescDetailed')
}

function roleLabelOf(role: DistillPreviewItemRoleOrFallback, t: DistillT): string {
  switch (role) {
    case 'user': return t('roleUser')
    case 'reasoning': return t('roleReasoning')
    case 'tool': return t('roleTool')
    case 'problem': return t('roleProblem')
    case 'digest': return t('roleDigest')
    case 'reply': return t('roleReply')
    case 'todo': return t('roleTodo')
  }
}

function defaultTitle(sourceTitle: string, level: DistillLevel, t: DistillT): string {
  const base = sourceTitle.trim()
  const suffix = tierLabelOf(level, t)
  const combined = base === '' ? suffix : `${base} · ${suffix}`
  return combined.length > 120 ? `${combined.slice(0, 119)}…` : combined
}

function errorKeyOf(code: string | undefined, fallback: 'loadFailed' | 'createFailed'):
  | 'subagentUnsupported'
  | 'emptyTurns'
  | 'loadFailed'
  | 'createFailed' {
  if (code === 'subagent-unsupported') return 'subagentUnsupported'
  if (code === 'no-completed-turns') return 'emptyTurns'
  return fallback
}

function renderItemBadge(item: DistillTurnPreviewItem, t: DistillT): string {
  const parts = [roleLabelOf(item.role, t)]
  if (item.role === 'tool' || item.role === 'problem') parts.push(item.label)
  if (item.exitCode !== undefined && item.exitCode !== 0) {
    parts.push(t('exitCode', { code: item.exitCode }))
  }
  if (item.shortened) parts.push(t('shortened'))
  return parts.join(' · ')
}

export function DistillModal({ request, locale, t, onClose, onCreated }: DistillModalProps) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errorText, setErrorText] = useState<string | undefined>()
  const [preview, setPreview] = useState<DistillPreviewResponse | undefined>()
  const [level, setLevel] = useState<DistillLevel>('summary')
  const [throughTurn, setThroughTurn] = useState(1)
  const [title, setTitle] = useState('')
  const [titleEdited, setTitleEdited] = useState(false)
  const [turnMenuOpen, setTurnMenuOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [submitError, setSubmitError] = useState<string | undefined>()
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    const controller = new AbortController()
    setPhase('loading')
    setErrorText(undefined)
    setSubmitError(undefined)
    setTitleEdited(false)
    const params = new URLSearchParams({ sessionId: request.sessionId, locale })
    if (request.anchorMessageId !== undefined && request.anchorMessageId !== '') {
      params.set('anchorMessageId', request.anchorMessageId)
    }
    void fetch(`${DISTILL_PREVIEW_PATH}?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    }).then(async response => {
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewResponse> & { error?: string } | undefined
      if (!aliveRef.current) return
      if (!response.ok || payload === undefined || !Array.isArray(payload.turns)) {
        setErrorText(t(errorKeyOf(payload?.error, 'loadFailed')))
        setPhase('error')
        return
      }
      const next = payload as DistillPreviewResponse
      setPreview(next)
      setThroughTurn(next.defaultThroughTurn || next.totalTurns || 1)
      setTitle(defaultTitle(next.sourceTitle, 'summary', t))
      setPhase('ready')
    }).catch(error => {
      if (controller.signal.aborted || !aliveRef.current) return
      setErrorText(error instanceof Error ? `${t('loadFailed')} (${error.message})` : t('loadFailed'))
      setPhase('error')
    })
    return () => {
      aliveRef.current = false
      controller.abort()
    }
  }, [locale, request.anchorMessageId, request.sessionId, t])

  useEffect(() => {
    if (preview !== undefined && !titleEdited) {
      setTitle(defaultTitle(preview.sourceTitle, level, t))
    }
  }, [level, preview, t, titleEdited])

  const tierOptions = useMemo<readonly SegmentedControlOption<DistillLevel>[]>(() => [
    { value: 'outline', label: t('tierOutline') },
    { value: 'summary', label: t('tierSummary') },
    { value: 'detailed', label: t('tierDetailed') },
  ], [t])

  const selectedTurns = useMemo(() => {
    if (preview === undefined) return []
    return preview.turns.slice(0, Math.min(Math.max(1, throughTurn), preview.totalTurns))
  }, [preview, throughTurn])

  const stats = useMemo(() => {
    let sourceTokens = 0
    let afterTokens = 0
    let keptTools = 0
    let foldedTools = 0
    let droppedTools = 0
    let keptProblems = 0
    for (const turn of selectedTurns) {
      sourceTokens += turn.sourceTokens
      const tier = turn.tiers[level]
      afterTokens += tier.tokens
      keptTools += tier.keptTools
      foldedTools += tier.foldedTools
      droppedTools += tier.droppedTools
      keptProblems += tier.keptProblems
    }
    const savedPct = sourceTokens > 0
      ? Math.max(0, Math.min(100, Math.round((1 - afterTokens / sourceTokens) * 100)))
      : 0
    return { sourceTokens, afterTokens, savedPct, keptTools, foldedTools, droppedTools, keptProblems }
  }, [level, selectedTurns])

  const canCreate = phase === 'ready'
    && preview !== undefined
    && preview.totalTurns > 0
    && title.trim() !== ''
    && !creating

  const handleConfirm = async (): Promise<void> => {
    if (!canCreate || preview === undefined) return
    setCreating(true)
    setSubmitError(undefined)
    try {
      const response = await fetch(DISTILL_CREATE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sessionId: request.sessionId,
          level,
          throughTurn,
          title: title.trim(),
          locale,
          ...(request.workspaceId ?? preview.workspaceId
            ? { workspaceId: request.workspaceId ?? preview.workspaceId }
            : {}),
        }),
      })
      const payload = await response.json().catch(() => undefined) as Partial<DistillCreateResponse> & { error?: string } | undefined
      if (!aliveRef.current) return
      if (!response.ok || payload?.ok !== true || typeof payload.sessionId !== 'string') {
        setSubmitError(t(errorKeyOf(payload?.error, 'createFailed')))
        setCreating(false)
        return
      }
      await onCreated(payload as DistillCreateResponse)
    } catch (error) {
      if (!aliveRef.current) return
      setSubmitError(error instanceof Error ? `${t('createFailed')} (${error.message})` : t('createFailed'))
      setCreating(false)
    }
  }

  return (
    <Modal
      open
      onClose={creating ? () => {} : onClose}
      title={t('modalTitle')}
      closeLabel={t('close')}
      footer={(
        <div className="dsh-distill-footer">
          <span className="dsh-distill-source-note">{t('sourceNote')}</span>
          <div className="dsh-distill-footer-actions">
            <Button variant="outline" size="sm" disabled={creating} onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-distill-confirm=""
              disabled={!canCreate}
              onClick={() => { void handleConfirm() }}
            >
              {creating ? t('creating') : t('create')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="dsh-distill-modal" data-distill-modal="">
        {phase === 'loading' ? (
          <div className="dsh-distill-state" role="status">
            <StateDot state="ongoing" size={12} />
            <span>{t('loading')}</span>
          </div>
        ) : phase === 'error' ? (
          <div className="dsh-distill-error" role="alert">{errorText ?? t('loadFailed')}</div>
        ) : preview === undefined || preview.totalTurns === 0 ? (
          <div className="dsh-distill-empty" role="status">
            <p>{t('emptyTurns')}</p>
            <p className="dsh-distill-muted">{t('noTurnsHint')}</p>
          </div>
        ) : (
          <>
            <div className="dsh-distill-controls">
              <div className="dsh-distill-field">
                <span className="dsh-distill-label">{t('tierLabel')}</span>
                <SegmentedControl
                  id="dsh-distill-tier"
                  label={t('tierLabel')}
                  value={level}
                  options={tierOptions}
                  disabled={creating}
                  onChange={next => setLevel(next)}
                />
              </div>

              <div className="dsh-distill-field dsh-distill-turn-field">
                <span className="dsh-distill-label">{t('cutpointLabel')}</span>
                <Menu
                  open={turnMenuOpen}
                  onClose={() => setTurnMenuOpen(false)}
                  portal
                  align="end"
                  selectedId={String(throughTurn)}
                  items={preview.turns.map(turn => ({
                    id: String(turn.turn),
                    label: `${t('cutpointOption', { turn: turn.turn, total: preview.totalTurns })} · ${turn.promptExcerpt}`,
                  }))}
                  onSelect={id => {
                    setTurnMenuOpen(false)
                    const parsed = Number(id)
                    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= preview.totalTurns) {
                      setThroughTurn(parsed)
                    }
                  }}
                  anchor={(
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={creating}
                      aria-haspopup="menu"
                      aria-expanded={turnMenuOpen}
                      data-distill-cutpoint=""
                      onClick={() => setTurnMenuOpen(open => !open)}
                    >
                      <span>{t('cutpointOption', { turn: throughTurn, total: preview.totalTurns })}</span>
                      <IconChevronDownOutlineRegular size={12} />
                    </Button>
                  )}
                />
              </div>
            </div>

            <p className="dsh-distill-tier-desc">{tierDescOf(level, t)}</p>

            <div className="dsh-distill-field">
              <label className="dsh-distill-label" htmlFor="dsh-distill-title-input">{t('titleLabel')}</label>
              <Input
                id="dsh-distill-title-input"
                value={title}
                maxLength={120}
                disabled={creating}
                placeholder={t('titlePlaceholder')}
                onChange={event => {
                  setTitleEdited(true)
                  setTitle(event.target.value)
                }}
                onKeyDown={event => {
                  if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter' && canCreate) {
                    event.preventDefault()
                    void handleConfirm()
                  }
                }}
              />
            </div>

            <div className="dsh-distill-stats" data-distill-stats="" data-distill-tier={level}>
              <span className="dsh-distill-stat-primary">
                {t('statsTokens', { after: stats.afterTokens, before: stats.sourceTokens })}
              </span>
              <span className="dsh-distill-stat-pill" data-saved={stats.savedPct > 0 ? 'true' : undefined}>
                {t('statsSaved', { percent: stats.savedPct })}
              </span>
              <span className="dsh-distill-stat-muted">
                {t('statsTools', { kept: stats.keptTools, folded: stats.foldedTools, dropped: stats.droppedTools })}
              </span>
              {stats.keptProblems > 0 ? (
                <span className="dsh-distill-stat-warn">
                  {t('statsProblems', { count: stats.keptProblems })}
                </span>
              ) : null}
            </div>

            <div className="dsh-distill-preview-section">
              <div className="dsh-distill-preview-head">
                <span>{t('previewHeading')}</span>
                <span className="dsh-distill-muted">{t('cutpointSummary', { turns: selectedTurns.length })}</span>
              </div>
              <div className="dsh-distill-preview" data-distill-preview="">
                {selectedTurns.map(turn => {
                  const tier = turn.tiers[level]
                  return (
                    <section key={turn.turn} className="dsh-distill-turn">
                      <div className="dsh-distill-turn-head">
                        <span>{t('turnHeading', { turn: turn.turn })}</span>
                        <span className="dsh-distill-muted">~{tier.tokens} tokens</span>
                      </div>
                      <ul className="dsh-distill-items">
                        {tier.items.map((item, idx) => (
                          <li key={idx} className="dsh-distill-item" data-role={item.role}>
                            <span className="dsh-distill-item-badge">{renderItemBadge(item, t)}</span>
                            <span className="dsh-distill-item-text">{item.text}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )
                })}
              </div>
            </div>

            {submitError !== undefined ? (
              <div className="dsh-distill-error" role="alert">{submitError}</div>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  )
}

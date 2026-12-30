import React from 'react'
import { useApp, useReader } from './store.jsx'
import { Button, IconButton, Select } from './ui.jsx'
import { IconBook, IconBookmark, IconCheck, IconChevronDown, IconClose, IconCopy, IconGrid, IconQuote, IconRefresh, IconSend, IconSpark, IconStop, IconTrash } from './icons.jsx'
import { Markdown } from './markdown.jsx'
import { createChatScroll } from './chat-scroll.js'
import { canAskWithImage, decodeRoute, encodeRoute, modelRouteOptions, withCurrentRoute } from './model-routes.js'
import { CHAT_FIGURE_LIMIT, buildChatTurn } from '../shared/chat-context.js'
import { answerEvidence, answerNote, savedSummary } from './chat-evidence.js'
import { isModelPaused, modelFailureMessage } from '../shared/model-failures.js'
import { copyText, uid } from './util.js'

const EMPTY_CHAT = []
const DOC_ROUTE = { providerId: 'dsh', model: '' }
const FIGURE_URL = /^data:image\/(?:png|jpeg);base64,/

function tokensOf(usage) {
  return usage?.totalTokens ?? usage?.total_tokens ??
    ((usage?.inputTokens ?? usage?.prompt_tokens ?? 0) + (usage?.outputTokens ?? usage?.completion_tokens ?? 0))
}

function sourceHeading(source, t) {
  const title = source.title ?? t('ai.context.selection', 'Selection')
  return source.page ? `${title} · P${source.page}` : title
}

function sourcePrompt(source, t) {
  if (source.kind === 'point') return t('ai.quick.point', 'Explain this finding')
  if (source.kind === 'media' && source.mediaKind === 'box') return t('ai.quick.box', 'Explain this callout')
  if (source.kind === 'media') return source.mediaKind === 'table'
    ? t('ai.quick.table', 'Explain this table') : t('ai.quick.figure', 'Explain this figure')
  return t('ai.quick.explain', 'Explain this passage')
}

function StreamStatus({ stage, started, count, t }) {
  const [elapsed, setElapsed] = React.useState(0)
  React.useEffect(() => {
    const timer = setInterval(() => setElapsed(Math.floor((performance.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [started])
  const label = {
    search: t('ai.retrieving', 'Finding passages…'),
    image: t('ai.preparingImage', 'Preparing image…'),
    waiting: t('ai.waiting', 'Waiting for the model…'),
    reasoning: t('ai.reasoning', 'Model is reasoning…'),
    generating: t('ai.generating', 'Writing…'),
    translate: t('ai.translating', 'Translating…'),
  }[stage]
  const waiting = stage === 'waiting' || stage === 'reasoning'
  const status = [
    waiting && count > 0 && t('ai.passageCount', '{count} passages selected', {count}),
    label,
    waiting && elapsed >= 12 && t('ai.canStop', 'You can stop at any time'),
  ].filter(Boolean).join(' · ')
  return <div className="dr-ai-thinking"><span /><div role="status">{status}</div><time>{elapsed}s</time></div>
}

const Message = React.memo(function Message({ message, question, handlers, saved, busy, t }) {
  const isUser = message.role === 'user'
  return (
    <div className={`dr-chat-msg${isUser ? ' is-user' : ''}`}>
      {message.quote ? <div className="dr-chat-quote" title={message.quote}>{message.quote}</div> : null}
      <div className={`dr-chat-bubble${isUser ? '' : ' dr-md'}`}>
        {isUser ? message.content : <Markdown text={message.content} citations={message.citations}
          onCitation={citation => handlers.current.cite(citation)} t={t} />}
      </div>
      {!isUser ? <div className="dr-chat-actions">
        <small className="dr-chat-meta" title={message.model}>{message.model}</small>
        <IconButton size="sm" icon={<IconCopy size={14} />} label={t('ai.copyAnswer', 'Copy answer')}
          onClick={() => handlers.current.copy(message)} />
        <IconButton size="sm" icon={saved ? <IconCheck size={15} /> : <IconBookmark size={14} />}
          label={saved ? t('ai.savedNote', 'Saved to notes') : t('ai.saveNote', 'Save to notes')}
          active={saved} disabled={saved} onClick={() => handlers.current.save(message, question)} />
        {question && question.task !== 'translate' ? <IconButton size="sm" icon={<IconRefresh size={14} />}
          label={t('ai.regenerate', 'Regenerate answer')} disabled={busy}
          onClick={() => handlers.current.regenerate(question)} /> : null}
      </div> : null}
    </div>
  )
})

export function AiPanel({ onClose }) {
  const { api, t, state, actions } = useApp()
  const reader = useReader()
  const { doc, session, askSource } = reader
  const { ai } = state.settings
  const [input, setInput] = React.useState(session?.ui.chatDraft ?? '')
  const [streaming, setStreaming] = React.useState(null)
  const [stage, setStage] = React.useState('search')
  const [showLatest, setShowLatest] = React.useState(false)
  const [sources, setSources] = React.useState([])
  const started = React.useRef(0)
  const handlers = React.useRef(null)
  const [error, setError] = React.useState('')
  const [receipt, setReceipt] = React.useState(null)
  const [figureNotice, setFigureNotice] = React.useState('')
  const [modelsInfo, setModelsInfo] = React.useState(null)
  const controllerRef = React.useRef(null)
  const mounted = React.useRef(true)
  const bodyRef = React.useRef(null)
  const [chatScroll] = React.useState(createChatScroll)
  const inputRef = React.useRef(null)
  const seenRequest = React.useRef(null)
  const pausedRoute = React.useRef('')

  const messages = Array.isArray(state.aux?.chat) ? state.aux.chat : EMPTY_CHAT
  const modelRef = ai.active.chat ?? DOC_ROUTE
  const selectedRoute = encodeRoute(modelRef)
  const modelOptions = withCurrentRoute(modelRouteOptions(t, modelsInfo?.dsh, ai.providers), selectedRoute)
  const contextMode = ai.chat.contextMode === 'section' ? 'section' : 'doc'
  const imageCapable = canAskWithImage(modelRef, ai.active.vision, modelsInfo?.dsh, ai.providers)
  const busy = streaming !== null
  const savedIds = React.useMemo(() => new Set((reader.annotations ?? [])
    .filter(a => a.target?.kind === 'chat').map(a => a.target.messageId)), [reader.annotations])
  const draft = value => {
    setInput(value)
    if (session) session.ui.chatDraft = value
  }

  React.useEffect(() => {
    const controller = new AbortController()
    api.rpc('ai.models', {}, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setModelsInfo(value) })
      .catch(() => undefined)
    return () => controller.abort()
  }, [api])

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      controllerRef.current?.abort()
    }
  }, [])

  React.useLayoutEffect(() => {
    if (bodyRef.current) {
      chatScroll.sync(bodyRef.current)
      setShowLatest(!chatScroll.following)
    }
  }, [chatScroll, messages, streaming, error, receipt, figureNotice])

  async function send(raw, { source = askSource, translate = false, summarize = false, clearInput = false,
    scope = contextMode, retryIndex = -1 } = {}) {
    const question = raw.trim()
    if (!question || !doc || controllerRef.current) return
    const anchorId = messages[retryIndex]?.anchorId ?? reader.chatAnchor()
    chatScroll.reset()
    const controller = new AbortController()
    const { signal } = controller
    controllerRef.current = controller
    started.current = performance.now()
    setStage(translate ? 'translate' : 'search')
    setSources([])
    setStreaming('')
    setError('')
    setFigureNotice('')
    setReceipt(null)
    const quote = source ? [sourceHeading(source, t), source.text].filter(Boolean).join('\n\n') : ''
    const user = { id: uid('msg'), role: 'user', content: question, quote, anchorId, createdAt: Date.now(),
      scope: summarize ? 'doc' : scope, task: translate ? 'translate' : summarize ? 'summary' : 'chat',
      ...(source ? { source } : {}) }
    const cachedSummary = summarize && retryIndex < 0 && savedSummary(state.aux)
    let candidates = []
    const appendAnswer = (content, model) => {
      const { citations } = answerEvidence(content, candidates)
      void actions.appendChat({ id: uid('msg'), role: 'assistant', content, model, citations, createdAt: Date.now() }, doc.id)
      return citations
    }
    let partial = ''
    const task = translate ? 'translate' : 'chat'
    const ref = translate ? ai.active.translate ?? DOC_ROUTE : modelRef
    const route = task + ':' + encodeRoute(ref)
    try {
      if (pausedRoute.current === route && !cachedSummary) {
        await api.rpc('ai.resumeProvider', { task, modelRef: ref }, { signal })
        signal.throwIfAborted()
        pausedRoute.current = ''
      }
      signal.throwIfAborted()
      if (clearInput) draft('')
      void actions.appendChat(user, doc.id)
      let result
      if (translate) {
        const response = await api.rpc('ai.translate', {
          texts: [source.text], targetLang: ai.targetLang, modelRef: ref, ref: { docId: doc.id },
        }, { signal })
        if (response?.errors?.[0]) throw response.errors[0]
        result = { text: response?.translations?.[0], model: response?.model }
      } else if (cachedSummary) {
        result = { text: cachedSummary }
        candidates = state.aux.summaryCitations ?? []
      } else {
        // Yield to the reader before scoring a long document. Do not delay a
        // fast lookup just to keep the retrieval indicator on screen.
        await globalThis.scheduler?.yield?.()
        signal.throwIfAborted()
        let figureImage
        if (source?.kind === 'media' && imageCapable) {
          setStage('image')
          const entry = reader.media.find(item => item.id === source.id)
          const image = entry ? await reader.mediaImages?.image(entry).catch(() => '') : ''
          if (typeof image === 'string' && image.length <= CHAT_FIGURE_LIMIT && FIGURE_URL.test(image)) figureImage = image
          else if (!signal.aborted) setFigureNotice(t('ai.figureUnavailable', 'The image could not be attached. The caption and available document text will be used.'))
        }
        signal.throwIfAborted()
        const { history, context: evidence } = buildChatTurn({
          blocks: reader.blocks, toc: reader.toc, source, quote, question, scope: user.scope, summarize,
          activeSection: reader.activeSection, activeBlockId: anchorId, entries: reader.translate?.entries,
          messages: retryIndex < 0 ? messages : messages.slice(0, retryIndex), maxContextChars: ai.chat.maxContextChars,
        })
        candidates = evidence.citations
        setSources(candidates)
        const context = { docId: doc.id, title: doc.title, sourceKind: source?.kind, figureImage,
          text: evidence.text, passages: evidence.passages, citationIds: candidates.map(c => c.id) }
        setStage('waiting')
        result = await api.stream('ai.chat', { messages: history, modelRef, context }, {
          onProgress: progress => {
            if (!signal.aborted && !partial && progress?.stage === 'reasoning') setStage('reasoning')
          },
          onDelta: delta => {
            if (signal.aborted) return
            if (!partial && delta) setStage('generating')
            partial += delta
            setStreaming(partial)
          },
        }, signal)
      }
      signal.throwIfAborted()
      const answer = result?.text?.trim() || partial.trim()
      if (!answer) {
        setError(t('ai.error.empty', 'The model returned an empty answer. Try again.'))
        return
      }
      const citations = appendAnswer(answer, result?.model)
      if (summarize && !cachedSummary) void actions.saveDocAux({ summary: answer, summaryCitations: citations }, doc.id)
      const tokens = tokensOf(result?.usage)
      const elapsed = ((performance.now() - started.current) / 1000).toFixed(1) + 's'
      setReceipt(cachedSummary ? t('ai.cachedSummary', 'Saved summary') : [
        elapsed, Number.isFinite(tokens) && tokens > 0 && t('ai.tokens', '{count} tokens', { count: tokens.toLocaleString() }),
      ].filter(Boolean).join(' · '))
    } catch (cause) {
      if (partial.trim()) appendAnswer(partial)
      if (mounted.current && !signal.aborted) {
        if (isModelPaused(cause)) pausedRoute.current = route
        setError(modelFailureMessage(cause, t) || t('ai.error', 'The model call failed: {message}', { message: cause?.message ?? String(cause) }))
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
      if (mounted.current) setStreaming(null)
    }
  }

  React.useEffect(() => {
    const request = reader.askRequest
    if (!request || request.id === seenRequest.current) return
    if (request.action === 'translate' && busy) return
    seenRequest.current = request.id
    reader.clearAskRequest()
    inputRef.current?.focus({ preventScroll: true })
    if (request.action === 'translate') {
      void send(t('ai.quick.translate', 'Translate this passage'), { source: request.source, translate: true })
    }
  }, [reader.askRequest, busy])

  handlers.current = {
    cite: reader.openCitation,
    async copy(message) {
      const ok = await copyText(answerEvidence(message.content, message.citations).text)
      actions.toast(ok ? t('common.copied', 'Copied') : t('ai.copyFailed', 'Copy failed'), ok ? 'success' : 'error')
    },
    save(message, question) {
      if (savedIds.has(message.id)) return
      const note = answerNote(message, question, t('ai.title', 'AI assistant'))
      if (reader.addAnnotation(note)) actions.toast(t('ai.noteAdded', 'Added to annotations'), 'success')
    },
    regenerate(question) {
      const index = messages.indexOf(question)
      if (index < 0) return
      const source = question.source ?? (question.quote ? { kind: 'text', text: question.quote } : null)
      void send(question.content, { source, scope: question.scope ?? contextMode,
        retryIndex: index, summarize: question.task === 'summary' })
    },
  }

  function jumpToLatest() {
    chatScroll.reset()
    chatScroll.sync(bodyRef.current)
    setShowLatest(false)
  }

  const changeModel = value => actions.patchSettings({ ai: { active: { chat: decodeRoute(value) } } }, { immediate: true })
  const heading = askSource ? sourceHeading(askSource, t) : ''
  const emptyChat = !messages.length && !busy && !error
  const summaryLabel = t('ai.quick.summary', 'Summarize the document')
  const summarizeDocument = () => void send(summaryLabel, { source: null, summarize: true })
  const modelLabel = modelOptions.find(option => option.value === selectedRoute)?.label
  const scopeSelect = <Select className="dr-ai-scope" aria-label={t('ai.scope', 'Reading context')} value={contextMode}
    options={[
      { value: 'doc', label: t('ai.context.doc', 'Whole document') },
      { value: 'section', label: t('ai.context.section', 'Current section') },
    ]}
    onChange={value => actions.patchSettings({ ai: { chat: { contextMode: value } } })} />

  return (
    <aside className="dr-aipanel" aria-label={t('ai.title', 'AI assistant')}>
      <header className="dr-aipanel-head">
        <span className="dr-ai-mark" aria-hidden="true"><IconSpark size={17} /></span>
        <div className="dr-ai-head-main">
          <div style={{display:'flex', alignItems:'center', flexWrap:'wrap', gap:6}}>
            <strong>{t('ai.title', 'AI assistant')}</strong>
            {doc && (!emptyChat || askSource) && !savedSummary(state.aux) ?
              <Button variant="ghost" size="sm" style={{height:20,padding:'0 4px',color:'var(--dr-chat-accent)'}}
                title={summaryLabel} aria-label={summaryLabel} disabled={busy} onClick={summarizeDocument}>
                {t('ai.summaryShort', 'Summarize')}
              </Button> : null}
          </div>
          <Select className="dr-ai-model" aria-label={t('settings.model.activeChat', 'Chat model')}
            title={modelLabel} value={selectedRoute} options={modelOptions} onChange={changeModel} disabled={busy} />
        </div>
        <IconButton size="sm" icon={<IconTrash size={15} />} label={t('ai.clearChat', 'Clear chat')}
          disabled={busy || !messages.length} onClick={() => {
            chatScroll.reset()
            setError('')
            setReceipt(null)
            void actions.saveDocAux({ chat: [] }, doc.id)
          }} />
        <IconButton size="sm" icon={<IconClose size={16} />} label={t('common.close', 'Close')} onClick={onClose} />
      </header>
      <div className="dr-chat-viewport">
      <div className="dr-aipanel-body" ref={bodyRef} role="log" aria-label={t('ai.history', 'Conversation')}
        onScroll={event => { chatScroll.observe(event.currentTarget); setShowLatest(!chatScroll.following) }}>
        {emptyChat ? (
          <div className="dr-ai-empty">
            <IconSpark size={25} />
            <strong>{t('ai.ready', 'Ask about this document')}</strong>
            <p>{t('ai.noMessages', 'Select a passage, figure or key point to ask about it.')}</p>
            {!askSource && doc ? <Button variant="ghost" size="sm" icon={<IconBook size={14} />}
              onClick={summarizeDocument}>
              {summaryLabel}
            </Button> : null}
          </div>
        ) : null}
        {messages.map((message, index) => <Message key={message.id ?? index} message={message} handlers={handlers}
          question={messages[index - 1]?.role === 'user' ? messages[index - 1] : null}
          busy={busy} saved={savedIds.has(message.id)} t={t} />)}
        {streaming ? (
          <div className="dr-chat-msg">
            <div className="dr-chat-bubble dr-md"><Markdown text={streaming} citations={sources}
              onCitation={reader.openCitation} t={t} /></div>
          </div>
        ) : null}
        {figureNotice ? <p className="dr-chat-meta" role="status">{figureNotice}</p> : null}
        {error ? <p className="dr-ai-error" role="alert">{error}</p> : null}
        {receipt ? <p className="dr-chat-meta dr-ai-receipt">{receipt}</p> : null}
      </div>
      {showLatest && <IconButton className="dr-chat-latest" label={t('ai.latest', 'Jump to latest')}
        icon={<IconChevronDown size={18} />} onClick={jumpToLatest} />}
      </div>
      {busy && <StreamStatus t={t} stage={stage} started={started.current} count={sources.length} />}
      <form className="dr-chat-composer" onSubmit={event => {
        event.preventDefault()
        void send(input, { clearInput: true })
      }}>
        {askSource ? (
          <div className="dr-ai-source" data-source-kind={askSource.kind}>
            {askSource.kind === 'media' ? <IconGrid size={15} /> : <IconQuote size={15} />}
            <div className="dr-ai-source-copy">
              <strong>{heading}</strong>
              {askSource.text ? <span title={askSource.text}>{askSource.text}</span> : null}
            </div>
            {scopeSelect}
            <IconButton size="sm" icon={<IconClose size={13} />} label={t('ai.removeSource', 'Remove source')}
              onClick={() => { setFigureNotice(''); reader.selectAskSource(null) }} />
          </div>
        ) : null}
        <div className="dr-chat-field">
          <textarea ref={inputRef} className="dr-chat-input" rows={2} value={input} maxLength={8000}
            aria-label={t('ai.question', 'Question')} placeholder={t('ai.placeholder', 'Ask anything about this document…')}
            onChange={event => draft(event.target.value)} onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              event.currentTarget.form.requestSubmit()
            }} />
          <div className="dr-chat-controls">
            {askSource ? (
              <div className="dr-ai-source-tools">
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void send(sourcePrompt(askSource, t))}>
                  {sourcePrompt(askSource, t)}
                </Button>
                {askSource.kind === 'media' ? <span>{imageCapable ? t('ai.figureImage', 'Image + document text') : t('ai.figureText', 'Caption + document text')}</span> : null}
              </div>
            ) : scopeSelect}
            {busy ? <button type="button" className="dr-chat-send is-stop" aria-label={t('ai.stop', 'Stop')} title={t('ai.stop', 'Stop')}
              onClick={() => controllerRef.current?.abort()}><IconStop size={16} /></button>
              : <button type="submit" className="dr-chat-send" aria-label={t('ai.send', 'Send')} title={t('ai.send', 'Send')}
                disabled={!doc || !input.trim()}><IconSend size={16} /></button>}
          </div>
        </div>
      </form>
    </aside>
  )
}

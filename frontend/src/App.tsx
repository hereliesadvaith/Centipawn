import { useEffect, useMemo, useRef, useState } from 'react'
import { Chess } from 'chess.js'
import { Chessboard } from 'react-chessboard'
import { analyze, classify, type LineInfo, type Classification } from './api'
import './App.css'

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

type MoveRecord = {
  ply: number
  san: string
  uciFromTo: string
  fenBefore: string
  fenAfter: string
  classification?: Classification
  cpl?: number
  bestSan?: string
}

const CLASS_COLORS: Record<Classification, string> = {
  brilliant: '#26c6da',
  best: '#66bb6a',
  great: '#9ccc65',
  good: '#bdbdbd',
  inaccuracy: '#ffb74d',
  mistake: '#ff8a65',
  blunder: '#e53935',
  book: '#90a4ae',
}

const CLASS_LABEL: Record<Classification, string> = {
  brilliant: '!! Brilliant',
  best: '★ Best',
  great: '!  Great',
  good: '   Good',
  inaccuracy: '?! Inaccuracy',
  mistake: '?  Mistake',
  blunder: '?? Blunder',
  book: '📖 Book',
}

// Map average centipawn loss to an estimated Elo. Piecewise-linear interpolation
// over hand-picked anchors that roughly match observed Lichess/chess.com ratings
// for a given accuracy. This is a rough estimate — single-game samples are noisy.
const ELO_ANCHORS: Array<[number, number]> = [
  [0, 2900], [10, 2600], [20, 2300], [35, 2000],
  [55, 1700], [85, 1400], [130, 1100], [200, 800], [400, 400],
]
function estimateElo(acpl: number): number {
  if (acpl <= ELO_ANCHORS[0][0]) return ELO_ANCHORS[0][1]
  for (let i = 0; i < ELO_ANCHORS.length - 1; i++) {
    const [x1, y1] = ELO_ANCHORS[i]
    const [x2, y2] = ELO_ANCHORS[i + 1]
    if (acpl <= x2) {
      const t = (acpl - x1) / (x2 - x1)
      return Math.round(y1 + t * (y2 - y1))
    }
  }
  return ELO_ANCHORS[ELO_ANCHORS.length - 1][1]
}

function formatEval(line: LineInfo | undefined): string {
  if (!line) return '—'
  if (line.mate_in != null) {
    const sign = line.mate_in > 0 ? '' : '-'
    return `M${sign}${Math.abs(line.mate_in)}`
  }
  if (line.score_cp == null) return '—'
  const v = line.score_cp / 100
  return (v >= 0 ? '+' : '') + v.toFixed(2)
}

export default function App() {
  const gameRef = useRef(new Chess())
  const [fen, setFen] = useState(START_FEN)
  const [history, setHistory] = useState<MoveRecord[]>([])
  const [cursor, setCursor] = useState(0) // 0 = start position; N = after N plies
  const [orientation, setOrientation] = useState<'white' | 'black'>('white')
  const [depth, setDepth] = useState(15)
  const [analysis, setAnalysis] = useState<LineInfo[]>([])
  const [analyzing, setAnalyzing] = useState(false)
  const [classifying, setClassifying] = useState(false)
  const [classifyingAll, setClassifyingAll] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [autoClassify, setAutoClassify] = useState(true)
  const [pgnHeader, setPgnHeader] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const cancelClassifyRef = useRef(false)
  const movelistRef = useRef<HTMLOListElement | null>(null)

  useEffect(() => {
    if (!movelistRef.current) return
    const el = movelistRef.current.querySelector('li.active') as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [cursor])

  const turn = useMemo(() => (fen.split(' ')[1] === 'w' ? 'white' : 'black'), [fen])
  const inReviewMode = history.length > 0 && cursor < history.length

  const counts = useMemo(() => {
    const blank = (): Record<Classification, number> => ({
      brilliant: 0, best: 0, great: 0, good: 0,
      inaccuracy: 0, mistake: 0, blunder: 0, book: 0,
    })
    const white = blank()
    const black = blank()
    let classified = 0
    let wCplSum = 0, wCplN = 0
    let bCplSum = 0, bCplN = 0
    for (const m of history) {
      if (!m.classification) continue
      classified++
      const isWhite = m.ply % 2 === 1
      ;(isWhite ? white : black)[m.classification]++
      if (m.cpl != null) {
        // Cap per-move cpl so a single missed mate doesn't dominate the average.
        const capped = Math.min(m.cpl, 1000)
        if (isWhite) { wCplSum += capped; wCplN++ } else { bCplSum += capped; bCplN++ }
      }
    }
    const wAcpl = wCplN ? wCplSum / wCplN : null
    const bAcpl = bCplN ? bCplSum / bCplN : null
    return {
      white, black, classified, total: history.length,
      wAcpl, bAcpl,
      wElo: wAcpl != null ? estimateElo(wAcpl) : null,
      bElo: bAcpl != null ? estimateElo(bAcpl) : null,
    }
  }, [history])

  async function runAnalyze(currentFen: string) {
    setAnalyzing(true)
    setError(null)
    try {
      const res = await analyze(currentFen, depth, 3)
      setAnalysis(res.lines)
    } catch (e: any) {
      setError(e?.message ?? String(e))
      setAnalysis([])
    } finally {
      setAnalyzing(false)
    }
  }

  async function runClassify(record: MoveRecord) {
    setClassifying(true)
    setError(null)
    try {
      const res = await classify(record.fenBefore, record.uciFromTo, depth, 3)
      setHistory((h) =>
        h.map((m) =>
          m.ply === record.ply
            ? { ...m, classification: res.classification, cpl: res.centipawn_loss, bestSan: res.best_move_san }
            : m,
        ),
      )
    } catch (e: any) {
      setError(e?.message ?? String(e))
    } finally {
      setClassifying(false)
    }
  }

  function onPieceDrop({
    sourceSquare,
    targetSquare,
  }: {
    sourceSquare: string
    targetSquare: string | null
  }): boolean {
    if (!targetSquare) return false
    // Only allow moves when at the live position (cursor at end of history).
    if (inReviewMode) return false
    const game = gameRef.current
    const fenBefore = game.fen()
    let move: ReturnType<Chess['move']> | null = null
    try {
      move = game.move({ from: sourceSquare, to: targetSquare, promotion: 'q' })
    } catch {
      return false
    }
    if (!move) return false

    const uci = move.from + move.to + (move.promotion ?? '')
    const record: MoveRecord = {
      ply: game.history().length,
      san: move.san,
      uciFromTo: uci,
      fenBefore,
      fenAfter: game.fen(),
    }
    setHistory((h) => [...h, record])
    setCursor((c) => c + 1)
    setFen(game.fen())
    setAnalysis([])

    runAnalyze(game.fen())
    if (autoClassify) runClassify(record)
    return true
  }

  function reset() {
    cancelClassifyRef.current = true
    gameRef.current = new Chess()
    setFen(START_FEN)
    setHistory([])
    setCursor(0)
    setAnalysis([])
    setPgnHeader(null)
    setError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function undo() {
    if (inReviewMode) return
    const game = gameRef.current
    game.undo()
    setFen(game.fen())
    setHistory((h) => h.slice(0, -1))
    setCursor((c) => Math.max(0, c - 1))
    setAnalysis([])
    runAnalyze(game.fen())
  }

  function flip() {
    setOrientation((o) => (o === 'white' ? 'black' : 'white'))
  }

  function jumpTo(targetCursor: number) {
    // Reset and replay first `targetCursor` plies. Does NOT touch `history`.
    const game = new Chess()
    for (let i = 0; i < targetCursor && i < history.length; i++) {
      try {
        game.move(history[i].san)
      } catch {
        break
      }
    }
    gameRef.current = game
    setFen(game.fen())
    setCursor(targetCursor)
    setAnalysis([])
    runAnalyze(game.fen())
  }

  async function handlePgnFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setError(null)
    try {
      const text = await file.text()
      const game = new Chess()
      // chess.js v1 `loadPgn` throws on invalid PGN. Earlier versions returned boolean.
      try {
        ;(game as any).loadPgn(text)
      } catch (err) {
        throw new Error('Could not parse PGN: ' + (err as Error).message)
      }
      const verbose = game.history({ verbose: true }) as Array<{
        from: string
        to: string
        promotion?: string
        san: string
        before: string
        after: string
      }>
      if (verbose.length === 0) {
        throw new Error('PGN has no moves')
      }
      const records: MoveRecord[] = verbose.map((m, i) => ({
        ply: i + 1,
        san: m.san,
        uciFromTo: m.from + m.to + (m.promotion ?? ''),
        fenBefore: m.before,
        fenAfter: m.after,
      }))

      // Try to pull a header for display.
      const headerMatch = text.match(/\[White\s+"([^"]+)"[^\]]*\][\s\S]*?\[Black\s+"([^"]+)"/)
      const header = headerMatch ? `${headerMatch[1]} – ${headerMatch[2]}` : file.name

      // Position the board at the END of the game so user sees the result;
      // they can click any move to rewind.
      gameRef.current = game
      setHistory(records)
      setCursor(records.length)
      setFen(game.fen())
      setAnalysis([])
      setPgnHeader(header)
      runAnalyze(game.fen())
    } catch (err: any) {
      setError(err?.message ?? String(err))
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  async function classifyAll() {
    if (classifyingAll || history.length === 0) return
    setClassifyingAll(true)
    setError(null)
    cancelClassifyRef.current = false
    try {
      for (const rec of history) {
        if (cancelClassifyRef.current) break
        if (rec.classification) continue
        try {
          const res = await classify(rec.fenBefore, rec.uciFromTo, depth, 3)
          setHistory((h) =>
            h.map((m) =>
              m.ply === rec.ply
                ? { ...m, classification: res.classification, cpl: res.centipawn_loss, bestSan: res.best_move_san }
                : m,
            ),
          )
        } catch (e: any) {
          setError(`Failed at move ${rec.ply}: ${e?.message ?? e}`)
          break
        }
      }
    } finally {
      setClassifyingAll(false)
    }
  }

  function stopClassifyAll() {
    cancelClassifyRef.current = true
  }

  const boardOptions = {
    position: fen,
    boardOrientation: orientation,
    onPieceDrop,
    animationDurationInMs: 150,
    allowDragging: !inReviewMode,
  }

  return (
    <div className="app">
      <div className="board-col">
        {pgnHeader && <div className="pgn-header">{pgnHeader}</div>}
        <div className="board-wrap">
          <Chessboard options={boardOptions} />
        </div>
        <div className="controls">
          <button onClick={() => runAnalyze(fen)} disabled={analyzing}>
            {analyzing ? 'Analysing…' : 'Analyse'}
          </button>
          <button onClick={undo} disabled={history.length === 0 || inReviewMode}>Undo</button>
          <button onClick={flip}>Flip</button>
          <button onClick={reset}>Reset</button>
          <button onClick={() => fileInputRef.current?.click()}>Upload PGN</button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pgn,text/plain"
            onChange={handlePgnFile}
            style={{ display: 'none' }}
          />
          {history.length > 0 && (
            classifyingAll ? (
              <button onClick={stopClassifyAll} className="danger">Stop</button>
            ) : (
              <button onClick={classifyAll}>Classify all</button>
            )
          )}
          <label className="depth">
            Depth
            <input
              type="number"
              min={6}
              max={24}
              value={depth}
              onChange={(e) => setDepth(Math.max(6, Math.min(24, Number(e.target.value) || 15)))}
            />
          </label>
          <label className="auto">
            <input
              type="checkbox"
              checked={autoClassify}
              onChange={(e) => setAutoClassify(e.target.checked)}
            />
            Auto-classify
          </label>
        </div>
        {history.length > 0 && (
          <div className="nav">
            <button onClick={() => jumpTo(0)} disabled={cursor === 0}>⏮</button>
            <button onClick={() => jumpTo(Math.max(0, cursor - 1))} disabled={cursor === 0}>◀</button>
            <span className="ply">
              {cursor === 0 ? 'start' : `move ${cursor} / ${history.length}`}
            </span>
            <button onClick={() => jumpTo(Math.min(history.length, cursor + 1))} disabled={cursor === history.length}>▶</button>
            <button onClick={() => jumpTo(history.length)} disabled={cursor === history.length}>⏭</button>
          </div>
        )}
        <div className="fen">
          <span className="label">FEN</span>
          <code>{fen}</code>
        </div>
      </div>

      <aside className="side">
        <section className="panel">
          <header>
            <h2>Engine</h2>
            <span className="turn">{turn === 'white' ? 'White to move' : 'Black to move'}</span>
          </header>
          {error && <div className="error">{error}</div>}
          <ul className="lines">
            {analysis.length === 0 && !analyzing && <li className="empty">No analysis yet.</li>}
            {analysis.map((line, i) => (
              <li key={i} className={`line ${i === 0 ? 'best' : ''}`}>
                <span className="rank">{i + 1}</span>
                <span className="eval">{formatEval(line)}</span>
                <span className="pv">{line.pv.join(' ')}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel">
          <header>
            <h2>Moves</h2>
            {(classifying || classifyingAll) && (
              <span className="badge classifying">classifying…</span>
            )}
          </header>
          {history.length > 0 && (
            <div className="summary">
              <div className="summary-head">
                <span />
                <span className="col-w">White</span>
                <span className="col-b">Black</span>
              </div>
              {(['brilliant', 'best', 'great', 'good', 'inaccuracy', 'mistake', 'blunder'] as Classification[]).map((c) => {
                const w = counts.white[c]
                const b = counts.black[c]
                if (w === 0 && b === 0) return null
                return (
                  <div key={c} className="summary-row">
                    <span className="tag" style={{ background: CLASS_COLORS[c] }}>{CLASS_LABEL[c]}</span>
                    <span className="col-w">{w}</span>
                    <span className="col-b">{b}</span>
                  </div>
                )
              })}
              {counts.classified > 0 && (
                <>
                  <div className="summary-row summary-stat">
                    <span className="stat-label">Avg CPL</span>
                    <span className="col-w">{counts.wAcpl != null ? counts.wAcpl.toFixed(1) : '—'}</span>
                    <span className="col-b">{counts.bAcpl != null ? counts.bAcpl.toFixed(1) : '—'}</span>
                  </div>
                  <div className="summary-row summary-stat est-elo">
                    <span className="stat-label">Est. Elo</span>
                    <span className="col-w">{counts.wElo ?? '—'}</span>
                    <span className="col-b">{counts.bElo ?? '—'}</span>
                  </div>
                </>
              )}
              <div className="summary-foot">
                {counts.classified} / {counts.total} moves classified
                {counts.classified < counts.total && counts.classified > 0 && ' · Elo is partial'}
              </div>
            </div>
          )}
          <ol className="movelist" ref={movelistRef}>
            {history.length === 0 && <li className="empty">Start.</li>}
            {history.map((m) => {
              const cls = m.classification
              const color = cls ? CLASS_COLORS[cls] : '#555'
              const label = cls ? CLASS_LABEL[cls] : '…'
              const num = Math.ceil(m.ply / 2)
              const side = m.ply % 2 === 1 ? '.' : '...'
              const isActive = cursor === m.ply
              return (
                <li
                  key={m.ply}
                  className={isActive ? 'active' : ''}
                  onClick={() => jumpTo(m.ply)}
                  role="button"
                >
                  <span className="movenum">{num}{side}</span>
                  <span className="san">{m.san}</span>
                  <span className="tag" style={{ background: color }}>{label}</span>
                  {cls && cls !== 'best' && cls !== 'brilliant' && m.bestSan && m.bestSan !== m.san && (
                    <span className="alt">
                      best: {m.bestSan} ({m.cpl != null && m.cpl > 5000 ? 'missed mate' : `${m.cpl} cp`})
                    </span>
                  )}
                </li>
              )
            })}
          </ol>
        </section>
      </aside>
    </div>
  )
}

const BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? 'http://127.0.0.1:8000'

export type LineInfo = {
  move: string
  san: string
  pv: string[]
  score_cp: number | null
  mate_in: number | null
}

export type AnalyzeResponse = {
  fen: string
  turn: 'white' | 'black'
  lines: LineInfo[]
}

export type Classification =
  | 'brilliant'
  | 'best'
  | 'great'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'blunder'
  | 'book'

export type ClassifyResponse = {
  classification: Classification
  centipawn_loss: number
  played_move_san: string
  best_move_san: string
  best_lines: LineInfo[]
  eval_before_cp: number | null
  eval_after_cp: number | null
  mate_before: number | null
  mate_after: number | null
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`${res.status} ${res.statusText}: ${text}`)
  }
  return res.json() as Promise<T>
}

export function analyze(fen: string, depth = 15, multipv = 3): Promise<AnalyzeResponse> {
  return post<AnalyzeResponse>('/analyze', { fen, depth, multipv })
}

export function classify(
  fen_before: string,
  move_uci: string,
  depth = 15,
  multipv = 3,
): Promise<ClassifyResponse> {
  return post<ClassifyResponse>('/classify', { fen_before, move_uci, depth, multipv })
}

import asyncio
import os
from contextlib import asynccontextmanager
from typing import Optional

import chess
import chess.engine
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

STOCKFISH_PATH = os.environ.get(
    "STOCKFISH_PATH",
    "/home/advaith/.stockfish/stockfish-ubuntu-x86-64",
)

# Piece values used to detect "brilliant" sacrifices (in centipawns of material).
PIECE_VALUE = {
    chess.PAWN: 100,
    chess.KNIGHT: 320,
    chess.BISHOP: 330,
    chess.ROOK: 500,
    chess.QUEEN: 900,
    chess.KING: 0,
}


class EngineHolder:
    """Single persistent UCI engine guarded by a lock."""

    def __init__(self, path: str):
        self.path = path
        self.engine: Optional[chess.engine.SimpleEngine] = None
        self.lock = asyncio.Lock()

    def start(self):
        self.engine = chess.engine.SimpleEngine.popen_uci(self.path)
        self.engine.configure({"Threads": 2, "Hash": 128})

    def stop(self):
        if self.engine is not None:
            self.engine.quit()
            self.engine = None


holder = EngineHolder(STOCKFISH_PATH)


@asynccontextmanager
async def lifespan(_: FastAPI):
    holder.start()
    try:
        yield
    finally:
        holder.stop()


app = FastAPI(title="Stockfish Analyzer", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class AnalyzeRequest(BaseModel):
    fen: str = Field(..., description="Position to analyse in FEN")
    depth: int = Field(15, ge=1, le=30)
    multipv: int = Field(3, ge=1, le=8)


class LineInfo(BaseModel):
    move: str           # UCI of the first move of the PV
    san: str            # SAN of the first move of the PV
    pv: list[str]       # PV in SAN, from side-to-move POV
    score_cp: Optional[int] = None
    mate_in: Optional[int] = None


class AnalyzeResponse(BaseModel):
    fen: str
    turn: str           # "white" | "black"
    lines: list[LineInfo]


class ClassifyRequest(BaseModel):
    fen_before: str
    move_uci: str
    depth: int = Field(15, ge=1, le=30)
    multipv: int = Field(3, ge=1, le=8)


class ClassifyResponse(BaseModel):
    classification: str  # brilliant | best | great | good | inaccuracy | mistake | blunder | book
    centipawn_loss: int
    played_move_san: str
    best_move_san: str
    best_lines: list[LineInfo]
    eval_before_cp: Optional[int] = None
    eval_after_cp: Optional[int] = None
    mate_before: Optional[int] = None
    mate_after: Optional[int] = None


def _score_to_cp(score: chess.engine.PovScore, pov_color: chess.Color) -> tuple[Optional[int], Optional[int]]:
    """Return (cp, mate_in) from the perspective of `pov_color`."""
    pov = score.pov(pov_color)
    if pov.is_mate():
        return None, pov.mate()
    return pov.score(mate_score=100000), None


def _signed_cp(score: chess.engine.PovScore, pov_color: chess.Color) -> int:
    """Single signed centipawn value from `pov_color` viewpoint; mates clamped to large values."""
    pov = score.pov(pov_color)
    if pov.is_mate():
        # Closer mates are more extreme. Sign matches `pov`.
        mate = pov.mate()
        sign = 1 if mate > 0 else -1
        return sign * (100000 - abs(mate))
    return pov.score(mate_score=100000)


def _pv_to_san(board: chess.Board, pv_moves: list[chess.Move], max_len: int = 8) -> list[str]:
    san_list: list[str] = []
    tmp = board.copy(stack=False)
    for mv in pv_moves[:max_len]:
        try:
            san_list.append(tmp.san(mv))
            tmp.push(mv)
        except Exception:
            break
    return san_list


def _info_list_to_lines(board: chess.Board, infos: list[dict]) -> list[LineInfo]:
    pov = board.turn
    out: list[LineInfo] = []
    for info in infos:
        pv = info.get("pv") or []
        if not pv:
            continue
        first = pv[0]
        cp, mate = _score_to_cp(info["score"], pov)
        try:
            san = board.san(first)
        except Exception:
            san = first.uci()
        out.append(
            LineInfo(
                move=first.uci(),
                san=san,
                pv=_pv_to_san(board, pv),
                score_cp=cp,
                mate_in=mate,
            )
        )
    return out


def _is_sacrifice(board_before: chess.Board, move: chess.Move) -> bool:
    """True if the move loses material (>= minor piece) when looking 1 ply ahead.

    We compare: value of piece moved vs value captured, plus whether the destination
    square is defended by an enemy piece that the mover cannot recapture favorably.
    Simplified — good enough as a heuristic.
    """
    moved_piece = board_before.piece_at(move.from_square)
    if moved_piece is None:
        return False
    captured = board_before.piece_at(move.to_square)
    gained = PIECE_VALUE[captured.piece_type] if captured else 0
    risked = PIECE_VALUE[moved_piece.piece_type]

    after = board_before.copy(stack=False)
    after.push(move)
    attackers = after.attackers(not moved_piece.color, move.to_square)
    if not attackers:
        return False
    defenders = after.attackers(moved_piece.color, move.to_square)
    # Net swing if opponent just takes back once: lose `risked`, regain min defender if we recapture.
    net = gained - risked
    if defenders:
        # Best-case: opponent captures (we lose `risked`), we recapture cheapest attacker.
        cheapest_attacker = min(PIECE_VALUE[after.piece_at(sq).piece_type] for sq in attackers)
        net = gained - risked + cheapest_attacker
    return net <= -200  # losing >= ~2 pawns of material


def _classify(cpl: int, played_uci: str, best_uci: str,
              board_before: chess.Board, played_move: chess.Move) -> str:
    if played_uci == best_uci:
        if _is_sacrifice(board_before, played_move):
            return "brilliant"
        return "best"
    if cpl < 10:
        return "best"
    if cpl < 30:
        return "great"
    if cpl < 90:
        return "good"
    if cpl < 200:
        return "inaccuracy"
    if cpl < 400:
        return "mistake"
    return "blunder"


@app.get("/health")
def health():
    return {"ok": holder.engine is not None, "engine": STOCKFISH_PATH}


@app.post("/analyze", response_model=AnalyzeResponse)
async def analyze(req: AnalyzeRequest):
    try:
        board = chess.Board(req.fen)
    except ValueError as e:
        raise HTTPException(400, f"Invalid FEN: {e}")

    if board.is_game_over():
        return AnalyzeResponse(
            fen=req.fen,
            turn="white" if board.turn else "black",
            lines=[],
        )

    async with holder.lock:
        loop = asyncio.get_running_loop()
        infos = await loop.run_in_executor(
            None,
            lambda: holder.engine.analyse(
                board,
                chess.engine.Limit(depth=req.depth),
                multipv=req.multipv,
            ),
        )

    return AnalyzeResponse(
        fen=req.fen,
        turn="white" if board.turn else "black",
        lines=_info_list_to_lines(board, infos),
    )


@app.post("/classify", response_model=ClassifyResponse)
async def classify(req: ClassifyRequest):
    try:
        board = chess.Board(req.fen_before)
    except ValueError as e:
        raise HTTPException(400, f"Invalid FEN: {e}")

    try:
        played_move = chess.Move.from_uci(req.move_uci)
    except ValueError as e:
        raise HTTPException(400, f"Invalid UCI move: {e}")

    if played_move not in board.legal_moves:
        raise HTTPException(400, "Move is not legal in this position")

    pov = board.turn
    played_san = board.san(played_move)

    async with holder.lock:
        loop = asyncio.get_running_loop()

        infos_before = await loop.run_in_executor(
            None,
            lambda: holder.engine.analyse(
                board,
                chess.engine.Limit(depth=req.depth),
                multipv=req.multipv,
            ),
        )

        # Analyse the position resulting from the played move (from same POV).
        board_after = board.copy(stack=False)
        board_after.push(played_move)
        if board_after.is_game_over():
            # Construct a terminal score from POV of the side that just moved.
            outcome = board_after.outcome()
            if outcome is None or outcome.winner is None:
                eval_after_cp_signed = 0
            else:
                eval_after_cp_signed = 100000 if outcome.winner == pov else -100000
            mate_after = None
            after_lines: list[LineInfo] = []
        else:
            info_after = await loop.run_in_executor(
                None,
                lambda: holder.engine.analyse(
                    board_after,
                    chess.engine.Limit(depth=req.depth),
                ),
            )
            eval_after_cp_signed = _signed_cp(info_after["score"], pov)
            _, mate_after = _score_to_cp(info_after["score"], pov)
            after_lines = []

    best_lines = _info_list_to_lines(board, infos_before)
    if not best_lines:
        raise HTTPException(500, "Engine returned no lines")

    best = best_lines[0]
    best_signed = _signed_cp(infos_before[0]["score"], pov)

    cpl = max(0, best_signed - eval_after_cp_signed)
    classification = _classify(cpl, played_move.uci(), best.move, board, played_move)

    eval_before_cp, mate_before = _score_to_cp(infos_before[0]["score"], pov)
    eval_after_cp_out = None if abs(eval_after_cp_signed) >= 99000 else eval_after_cp_signed

    return ClassifyResponse(
        classification=classification,
        centipawn_loss=cpl,
        played_move_san=played_san,
        best_move_san=best.san,
        best_lines=best_lines,
        eval_before_cp=eval_before_cp,
        eval_after_cp=eval_after_cp_out,
        mate_before=mate_before,
        mate_after=mate_after,
    )

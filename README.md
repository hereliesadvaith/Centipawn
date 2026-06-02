# Centipawn

React + FastAPI app that wraps the local Stockfish 17 binary
(`/path/to/stockfish/folder/stockfish-ubuntu-x86-64`) to analyse positions
and label every move you play as Brilliant / Best / Good / Inaccuracy / Mistake / Blunder.

## Running

Two terminals.

### 1. Backend

```bash
./backend/run.sh
# → http://127.0.0.1:8000
```

The script activates the `stockfish-ui` conda env and starts uvicorn with reload.

Override the engine path with `STOCKFISH_PATH=/path/to/stockfish ./backend/run.sh`.

### 2. Frontend

```bash
cd frontend
npm run dev
# → http://localhost:5173
```

Drag pieces on the board. Each move is auto-classified against Stockfish's top
choice; the right-hand panel shows the engine's top 3 lines and evaluations
for the current position.

## Endpoints

- `POST /analyze` — `{ fen, depth, multipv }` → top engine lines with PV + cp/mate score
- `POST /classify` — `{ fen_before, move_uci, depth }` → classification + centipawn loss + best move

## Notes

- Stockfish is configured for 2 threads / 128 MB hash (see `backend/app.py`).
- "Brilliant" requires the move to be the engine's top choice *and* a material
  sacrifice (loses ≥ a minor piece on the next ply). This is a heuristic; a
  proper Lichess-style classifier would also check for tactical motifs.
- Depth slider in the UI ranges 6–24; higher is slower and more accurate.

#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
source /home/advaith/.miniconda/etc/profile.d/conda.sh
conda activate stockfish-ui
exec uvicorn app:app --host 127.0.0.1 --port 8000 --reload

#!/usr/bin/env python3
"""Local Lewis speech worker. Parent sends JSON lines; stdout is uint32be length + PCM16 WAV.

15 Nov 2026: stdout carries only framed audio, and transcripts never touch disk or logs.
A zero-length frame reports generation failure without revealing dependency errors.
"""
import contextlib
import io
import json
import os
import struct
import sys
import wave

# 15 Nov 2026: four threads cut measured FP32 latency 38%; cap CPU use for the terminal server.
os.environ.setdefault("OMP_NUM_THREADS", "4")
import numpy as np
import onnxruntime as ort
from kokoro_onnx import Kokoro

options = ort.SessionOptions()
options.intra_op_num_threads = 4
options.inter_op_num_threads = 1
with open(os.devnull, "w") as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
    session = ort.InferenceSession(sys.argv[1], sess_options=options, providers=["CPUExecutionProvider"])
    kokoro = Kokoro.from_session(session, sys.argv[2])

for line in sys.stdin.buffer:
    try:
        item = json.loads(line)
        text = item["text"]
        if not isinstance(text, str) or not text.strip() or len(text) > 12000:
            raise ValueError("invalid text")
        with open(os.devnull, "w") as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
            samples, rate = kokoro.create(text, voice="bm_lewis", lang="en-gb", speed=1.0)
        pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(rate)
            wav.writeframes(pcm)
        audio = output.getvalue()
        if len(audio) > 18 * 1024 * 1024:
            raise ValueError("audio too long")
        sys.stdout.buffer.write(struct.pack(">I", len(audio)) + audio)
        sys.stdout.buffer.flush()
    except Exception:
        sys.stdout.buffer.write(struct.pack(">I", 0))
        sys.stdout.buffer.flush()

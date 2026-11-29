"""Experiment: dynamic int8 quantization variants of the Linear layers (CPU).

Baseline = fp32 + Numba scan. Each variant: time + similarity to the baseline.
usage: python quant_exp.py <wav> [seconds]
"""
import copy
import sys
import time

import numpy as np
import torch
from inworld import voice_isolation as vi
from inworld.voice_isolation import scan
from torch.ao.quantization import (default_dynamic_qconfig,
                                   per_channel_dynamic_qconfig,
                                   quantize_dynamic)

import scan_numba

scan.selective_scan = (lambda u, delta, a, b, c, d, z=None, state=None:
                       scan_numba.selective_scan(u, delta, a, b, c, d, z, state))
torch.backends.quantized.engine = "onednn"

wav, sr = vi.load_audio(sys.argv[1])
if len(sys.argv) > 2:
    wav = wav[:int(sr * float(sys.argv[2]))]
dur = len(wav) / sr

m = vi.VoiceIsolator("inworld/voice-isolator")
orig = m.model


def run(label):
    m.isolate(wav[:sr], sr)  # warm-up
    t = time.time()
    v = m.isolate(wav, sr)
    dt = time.time() - t
    out = np.asarray(v.detach().cpu() if hasattr(v, "detach") else v)
    return label, dt, out


def snr(ref, x):
    n = min(len(ref), len(x))
    err = ref[:n] - x[:n]
    return 10 * np.log10((ref[:n] ** 2).sum() / ((err ** 2).sum() + 1e-20))


def variant(qconfig, skip_heads):
    skip = ("dt_proj", "condition")  # tiny; Mamba reads .weight / 1-D input
    spec = {}
    for name, mod in orig.named_modules():
        if not isinstance(mod, torch.nn.Linear) or name.endswith(skip):
            continue
        if skip_heads and ".heads." in name:
            continue
        spec[name] = qconfig
    return quantize_dynamic(copy.deepcopy(orig), spec, dtype=torch.qint8), len(spec)


label, base_t, ref = run("fp32 + numba")
print(f"{label:34s} {base_t:5.1f}s  RTF {base_t/dur:4.2f}x  (baseline)", flush=True)
vi.save_audio("ab_input.wav", wav, sr, subtype="FLOAT")
vi.save_audio("ab_fp32.wav", torch.from_numpy(ref), sr, subtype="FLOAT")

for name, qc, skip_heads in [
    ("int8 per-tensor, all", default_dynamic_qconfig, False),
    ("int8 per-channel, all", per_channel_dynamic_qconfig, False),
    ("int8 per-channel, heads fp32", per_channel_dynamic_qconfig, True),
]:
    m.model, count = variant(qc, skip_heads)
    label, t, out = run(name)
    print(f"{label:34s} {t:5.1f}s  RTF {t/dur:4.2f}x  speedup {base_t/t:4.2f}x  "
          f"SNR vs fp32 {snr(ref, out):5.1f} dB  ({count} layers)", flush=True)
    vi.save_audio("ab_" + name.replace(", ", "_").replace(" ", "_") + ".wav",
                  torch.from_numpy(out), sr, subtype="FLOAT")

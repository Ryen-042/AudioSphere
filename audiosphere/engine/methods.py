"""The isolation methods a person can pick, and what to tell them about each.

Everything the UI shows about a method (what it does, pros and cons, speed)
lives here, next to the engine that runs it, so the two cannot drift apart.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

CLEAN_VOICE = "clean-voice"
SEPARATE_BEST = "separate-best"
SEPARATE_FAST = "separate-fast"


@dataclass(frozen=True)
class Method:
    id: str
    name: str
    summary: str
    does: str
    pros: tuple[str, ...]
    cons: tuple[str, ...]
    # Processing time per second of audio on the CPU this was measured on
    # (an 11th-gen Core i5 laptop); ``None`` for a custom model not tested yet.
    cpu_seconds_per_second: float | None
    # Library names of the two files made: (wanted part, what was removed)
    outputs: tuple[str, str]
    # The stem separators' model file inside ``models/separation``.
    model_file: str | None = None
    # A model the person added to the models folder (see ``custom``), and why
    # it cannot be used yet, if it cannot.
    custom: bool = False
    problem: str | None = None
    # A short name for file names when several methods are compared ("RoFormer").
    short: str = ""

    def describe(self) -> dict:
        data = asdict(self)
        data["cpuSecondsPerSecond"] = data.pop("cpu_seconds_per_second")
        data.pop("model_file")
        data["pros"] = list(self.pros)
        data["cons"] = list(self.cons)
        data["outputs"] = list(self.outputs)
        return data


METHODS: dict[str, Method] = {
    CLEAN_VOICE: Method(
        id=CLEAN_VOICE,
        name="Clean voice",
        summary="Keeps the main speaker, removes everything else.",
        does=("Treats everything except the foreground voice as noise: music, "
              "room sound and other people. A singer counts as part of the music."),
        pros=("The one made for speech: interviews, podcasts, calls, noisy recordings",
              "Removes steady noise and room sound as well as music"),
        cons=("Does not split a song into vocals and music: the singer is removed too",
              "Slowest of the three, and the output is mono at 48 kHz"),
        cpu_seconds_per_second=9.7,
        outputs=("voice", "background"),
        short="Voice Isolator",
    ),
    SEPARATE_BEST: Method(
        id=SEPARATE_BEST,
        name="Separate vocals – best quality",
        summary="Splits a song into the singer and the music (MelBand RoFormer).",
        does=("A stem-separation model trained on songs. Gives the vocals and the "
              "music behind them as two stereo files."),
        pros=("Best separation of the three; the cleanest vocals and music",
              "Keeps stereo, full 44.1 kHz detail"),
        cons=("Slower than the fast option, and its model file is large (871 MB)",
              "Made for songs, not for cleaning up noise"),
        cpu_seconds_per_second=4.9,
        outputs=("vocals", "music"),
        model_file="vocals_mel_band_roformer.ckpt",
        short="RoFormer",
    ),
    SEPARATE_FAST: Method(
        id=SEPARATE_FAST,
        name="Separate vocals – faster",
        summary="Splits a song into the singer and the music (MDX-Net).",
        does=("A smaller stem-separation model. Gives the vocals and the music "
              "behind them as two stereo files."),
        pros=("About 1.7 times faster than best quality",
              "Small model file (64 MB)"),
        cons=("Slightly less clean than best quality in listening tests",
              "Made for songs, not for cleaning up noise"),
        cpu_seconds_per_second=2.9,
        outputs=("vocals", "music"),
        model_file="Kim_Vocal_2.onnx",
        short="MDX-Net",
    ),
}


def get(method_id: str) -> Method:
    try:
        return METHODS[method_id]
    except KeyError:
        raise ValueError("Unknown isolation method.") from None

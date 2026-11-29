# PyInstaller spec for AudioSphere (run through packaging/build.py).
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

ROOT = Path(SPECPATH).parent
STAGE = ROOT / "build" / "stage"

datas = [
    (str(ROOT / "ui" / "dist"), "ui/dist"),
    (str(STAGE / "bin"), "bin"),
    (str(ROOT / "models"), "models"),  # the permanent model store
    (str(ROOT / "packaging" / "THIRD-PARTY-NOTICES.txt"), "."),
]

# onnx2torch (used for the MDX-Net model) needs torchvision's compiled operators
tv_datas, tv_binaries, tv_hidden = collect_all("torchvision")

# Python files kept on disk instead of inside the program:
# - audiosphere: the app's own code, so an update is a file copy (packaging/update.py;
#   Numba also compiles from source, so scan_numba.py must be readable anyway)
# - the libraries a downloaded GPU runtime replaces (see audiosphere/gpu.py)
FILES = {name: "py" for name in ("audiosphere", "torch", "torchvision", "torchaudio", "onnxruntime")}

a = Analysis(
    [str(ROOT / "packaging" / "launch.py")],
    pathex=[str(ROOT)],
    binaries=tv_binaries,
    datas=datas + collect_data_files("audio_separator") + tv_datas,
    hiddenimports=["inworld.voice_isolation", "numba", "webview.platforms.edgechromium",
                   # the separator picks its architecture by name at run time
                   *collect_submodules("audio_separator"), *tv_hidden],
    excludes=["tkinter", "matplotlib", "pytest", "IPython", "notebook"],
    module_collection_mode=FILES,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="AudioSphere",
    console=False,
)
coll = COLLECT(exe, a.binaries, a.datas, name="AudioSphere")

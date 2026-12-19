"""Entry script of the Kev helper, run by the launcher and nothing else.

This version only proves the bundle: it imports Kev's scoring modules and their native
dependencies, runs one synthetic calculation on the Metal GPU, checks that every module and
library it loaded comes from the bundle or the system, and prints one JSON line.
"""

import ctypes
import json
import os
import sys


def main():
    contents = os.path.dirname(os.path.dirname(os.path.realpath(sys.executable))) + os.sep

    import numpy as np
    import torch

    import mlx.core as mx

    import kev.api  # noqa: F401
    import kev.checkpoint  # noqa: F401
    import kev.mlx_model  # noqa: F401
    import kev.model  # noqa: F401

    if not mx.metal.is_available():
        raise SystemExit("Metal is unavailable")
    a = mx.arange(4096, dtype=mx.float32).reshape(64, 64) / 4096
    on_gpu = mx.sum(mx.matmul(a, a.T, stream=mx.gpu), stream=mx.gpu)
    mx.eval(on_gpu)
    n = np.arange(4096, dtype=np.float32).reshape(64, 64) / 4096
    t = torch.from_numpy(n)
    expected = float((n.astype(np.float64) @ n.T.astype(np.float64)).sum())
    for got in (float(on_gpu.item()), float((t @ t.T).sum())):
        if abs(got - expected) > 1e-3 * expected:
            raise SystemExit(f"unexpected result {got}, expected {expected}")

    libc = ctypes.CDLL(None)
    libc._dyld_get_image_name.restype = ctypes.c_char_p
    images = [
        os.path.realpath(libc._dyld_get_image_name(i).decode())
        for i in range(libc._dyld_image_count())
    ]
    system = ("/usr/lib/", "/System/Library/")
    foreign_images = [p for p in images if not p.startswith((contents, *system))]
    foreign_modules = sorted(
        name
        for name, module in list(sys.modules.items())
        if getattr(module, "__file__", None)
        and not os.path.realpath(module.__file__).startswith(contents)
    )
    foreign_paths = [p for p in sys.path if not os.path.realpath(p).startswith(contents)]
    flags = sys.flags
    isolated = (
        flags.isolated
        and flags.ignore_environment
        and flags.no_user_site
        and flags.no_site
        and flags.safe_path
        and flags.dont_write_bytecode
        and "site" not in sys.modules
    )
    report = {
        "ok": bool(isolated and not foreign_images and not foreign_modules and not foreign_paths),
        "isolated": bool(isolated),
        "argv": sys.argv[1:],
        "metal": {"device": str(mx.default_device()), "sum": float(on_gpu.item())},
        "versions": {
            "python": sys.version.split()[0],
            "mlx": mx.__version__,
            "numpy": np.__version__,
            "torch": torch.__version__,
        },
        "path": sys.path,
        "home": os.environ.get("HOME"),
        "foreign_images": foreign_images,
        "foreign_modules": foreign_modules,
        "foreign_paths": foreign_paths,
        "modules": len(sys.modules),
        "images": len(images),
    }
    print(json.dumps(report, sort_keys=True))
    if not report["ok"]:
        raise SystemExit(1)


main()

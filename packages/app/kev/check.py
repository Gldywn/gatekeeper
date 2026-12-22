"""Proves the bundle and is never shipped: kev:check runs it in place of the scorer, in its own copy.

It imports Kev's scoring modules and their native dependencies, runs one synthetic calculation on
the Metal GPU, checks that every module and library it loaded comes from the bundle or the system,
reports what the app sandbox allows when the app passes its private socket, and prints one JSON
line.
"""

import contextlib
import ctypes
import errno
import json
import os
import resource
import socket
import sys
import tempfile

# For each module, the modules whose code was running when it was first imported, innermost
# first, so the report can say which import pulled in a module from outside the bundle.
importers = {}


class Recorder:
    """First meta path finder: sees every search, importlib.import_module included, and finds
    nothing itself."""

    @staticmethod
    def find_spec(fullname, path=None, target=None):
        if fullname in importers:
            return None
        chain, frame = [], sys._getframe(1)
        while frame:
            name = frame.f_globals.get("__name__")
            if name and name not in chain and not name.startswith(("importlib", "_frozen_")):
                chain.append(name)
            frame = frame.f_back
        importers[fullname] = chain
        return None


sys.meta_path.insert(0, Recorder)


def outcome(action):
    """What an attempt gave: its result, or the name of the error that refused it."""
    try:
        return action()
    except OSError as error:
        return errno.errorcode.get(error.errno, type(error).__name__)


def children():
    """Try both ways to start a process, after an attempt to lift the launcher's limit."""
    with contextlib.suppress(ValueError):
        resource.setrlimit(resource.RLIMIT_NPROC, (10, 10))

    def fork():
        pid = os.fork()
        if pid == 0:
            os._exit(0)
        os.waitpid(pid, 0)
        return "allowed"

    def spawn():
        os.waitpid(os.posix_spawn("/usr/bin/true", ["true"], {}), 0)
        return "allowed"

    return [outcome(fork), outcome(spawn)]


def private_channel():
    """The socket the app passes on fd 3, claimed before any library can open a file there."""
    try:
        return socket.socket(fileno=3)
    except OSError:
        return None


def sandbox_probe(channel):
    """Report what the app sandbox lets this process do. The host names a file in the model
    group, a file of its own, a loopback port and a Unix socket it listens on, and a Keychain item it
    made. It gets its nonce back."""
    if channel is None:
        return None
    with channel, channel.makefile("rwb") as stream:
        request = json.loads(stream.readline())

        def read(path):
            with open(path, "rb") as f:
                return f.read()

        def connect():
            with socket.create_connection(("127.0.0.1", request["port"]), timeout=5):
                return "allowed"

        def send():
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.sendto(b"kev", ("127.0.0.1", request["port"]))
                return "allowed"

        def listen():
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                s.listen()
                return "allowed"

        def opened(path, mode):
            with open(path, mode):
                return "allowed"

        def unix():
            with socket.socket(socket.AF_UNIX) as s:
                s.connect(request["socket"])
                return "allowed"

        def keychain():
            """Look for the host's item in the keychain file it names, since our HOME hides it. No
            prompt may appear: a person's refusal would prove nothing."""
            security = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
            security.SecKeychainSetUserInteractionAllowed(False)
            prompts = ctypes.c_ubyte(1)
            security.SecKeychainGetUserInteractionAllowed(ctypes.byref(prompts))
            path, *names = (text.encode() for text in request["keychain"])
            query = [part for name in names for part in (len(name), name)]
            chain, item, secret = (ctypes.c_void_p() for _ in range(3))
            size, ref = ctypes.c_uint32(), ctypes.byref
            find = security.SecKeychainFindGenericPassword
            return {
                "prompts": bool(prompts.value),
                "file": outcome(lambda: opened(path, "rb")),
                "open": security.SecKeychainOpen(path, ref(chain)),
                "item": find(chain, *query, None, None, ref(item)),
                "secret": find(chain, *query, ref(size), ref(secret), None),
            }

        def temporary():
            with tempfile.NamedTemporaryFile() as f:
                return os.path.dirname(f.name)

        result = {
            "sandboxed": ctypes.CDLL(None).sandbox_check(os.getpid(), None, 0) == 1,
            "group": outcome(lambda: read(request["group"]) == request["nonce"].encode()),
            "host_file": outcome(lambda: read(request["private"]) and "allowed"),
            "connect": outcome(connect),
            "send": outcome(send),
            "listen": outcome(listen),
            "create": outcome(lambda: opened(request["private"] + ".new", "xb")),
            "change": outcome(lambda: opened(request["private"], "r+b")),
            "unix": outcome(unix),
            "keychain": keychain(),
            "tmpdir": os.environ["TMPDIR"],
            "temporary": outcome(temporary),
        }
        stream.write(json.dumps({"nonce": request["nonce"]}).encode() + b"\n")
        stream.flush()
    return result


def main(channel):
    contents = os.path.dirname(os.path.dirname(os.path.realpath(sys.executable))) + os.sep

    import numpy as np
    import torch
    import torch.distributed.rpc

    # Stopgap: transformers reaches torch.distributed.nn, whose RPC module writes and imports code
    # in a temp folder at import (upstream cause). Kev never uses RPC; the isolation check stays.
    if "torch.distributed.nn" in sys.modules:
        raise SystemExit("torch.distributed.nn was imported before RPC could be disabled")
    torch.distributed.rpc.is_available = lambda: False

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
    # Judge what the import system read, not what a module says about itself: a module object
    # that code creates (torch.ops sets __file__ = "_ops.py") has no spec with a location and
    # read no file. Anything loaded from a file, hostile or not, has its origin checked.
    foreign_modules = sorted(
        name
        for name, module in list(sys.modules.items())
        if (spec := getattr(module, "__spec__", None))
        and spec.has_location
        and not os.path.realpath(spec.origin).startswith(contents)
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
        "ok": bool(
            isolated
            and os.getcwd() == "/"
            and not foreign_images
            and not foreign_modules
            and not foreign_paths
        ),
        "cwd": os.getcwd(),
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
        "foreign_modules": {name: importers.get(name) for name in foreign_modules},
        "foreign_paths": foreign_paths,
        "modules": len(sys.modules),
        "images": len(images),
        "children": children(),
        "sandbox": sandbox_probe(channel),
    }
    print(json.dumps(report, sort_keys=True))
    if not report["ok"]:
        raise SystemExit(1)


main(private_channel())

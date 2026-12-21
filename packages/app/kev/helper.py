"""Entry script of the Kev helper, run by the launcher and nothing else.

It serves one private socket on fd 3 with JSON lines and stops when that socket closes. The app
first names the folder of model files it has just verified. The helper loads them, scores one
synthetic read and reports ready. Each later request gets one reply, in order: the length of its
longest question in tokens, or the probability of yes for every question. An error ends the
process: the app then leaves the read to a person.
"""

import json
import math
import socket
import time

# Claimed before any library can open a file on the same descriptor.
channel = socket.socket(fileno=3)

PROTOCOL = 1
# Kev-4B's validated context, for one question together with the whole state and its markers.
LIMIT = 8192
UNBOUNDED = 1 << 30


def load(folder, mark):
    import torch
    import torch.distributed.rpc

    # Stopgap: transformers reaches torch.distributed.nn, whose RPC module writes and imports code
    # in a temp folder at import (upstream cause). Kev never uses RPC; kev:check proves the result.
    torch.distributed.rpc.is_available = lambda: False

    from kev.checkpoint import Meta
    from kev.mlx_model import MLXDecisionModel, load_base, merge_lora
    from kev.model import pad_id
    from transformers import AutoTokenizer

    mark("imports")
    # Kev's own loader resolves the base on the Hub, so its steps run here on local files only.
    tok = AutoTokenizer.from_pretrained(folder, local_files_only=True, trust_remote_code=False)
    head = torch.load(f"{folder}/head.pt", map_location="cpu", weights_only=True)
    meta = Meta.from_dict(head)
    if meta.weights != "lora" or meta.option_isolation or meta.special_embeddings:
        raise ValueError("unexpected checkpoint")
    if not (math.isfinite(meta.temperature) and meta.temperature > 0):
        raise ValueError("unexpected temperature")
    lm = load_base(folder)
    mark("weights")
    merge_lora(lm, folder)
    mark("adapter")
    model = MLXDecisionModel(lm, pad_id(tok), head_dim=meta.head_dim)
    if model.dtype != "bfloat16":
        raise ValueError(f"unexpected weights: {model.dtype}")
    model.head.load_state_dict(meta.head)
    model.head.temperature = meta.temperature
    return tok, model.eval()


def answer(tok, model, request):
    from kev.api import SystemOneRequest, prepare_request, to_answers, to_record
    from kev.model import ContextOverflow, rows_of

    asked = SystemOneRequest(state=request["state"], questions=request["questions"])
    record, meta = to_record(prepare_request(asked))
    if not request["score"]:
        # Without a cap, so the app learns the real length of what it must not score.
        encoded = model.encode(tok, record, max_state=UNBOUNDED, max_branch=UNBOUNDED, strict=True)
        state, _, rows = rows_of(encoded)
        return len(state) + max(len(row["ids"]) for row in rows)
    try:
        encoded = model.encode(tok, record, max_state=LIMIT, max_branch=LIMIT, strict=True)
    except ContextOverflow:
        return "overflow"
    answers = to_answers([p.tolist() for p in model.probs(encoded)], meta)
    return {name: a["noul"] for name, a in answers.items()}


def main(stream):
    def reply(value):
        stream.write(json.dumps(value, allow_nan=False).encode() + b"\n")
        stream.flush()

    folder = json.loads(stream.readline())["model"]
    seconds, last = {}, time.monotonic()

    def mark(phase):
        nonlocal last
        now = time.monotonic()
        seconds[phase], last = round(now - last, 2), now

    tok, model = load(folder, mark)
    from kev.model import SPECIAL

    # The first pass compiles the Metal kernels, before a read has to wait for them.
    question = {"type": "noul", "instructions": "Does this statement change data?"}
    warm = answer(
        tok,
        model,
        {
            "score": True,
            "state": {"sql": "SELECT $1"},
            "questions": {str(i): question for i in range(5)},
        },
    )
    if len(warm) != 5 or not all(0 <= p <= 1 for p in warm.values()):
        raise ValueError("unexpected warm-up")
    mark("warm")
    reply(
        {
            "protocol": PROTOCOL,
            "limit": LIMIT,
            "dtype": model.dtype,
            "temperature": model.head.temperature,
            "delimiters": tok.convert_tokens_to_ids(SPECIAL),
            "seconds": seconds,
        }
    )
    for line in stream:
        request = json.loads(line)
        reply({"id": request["id"], "value": answer(tok, model, request)})


with channel, channel.makefile("rwb") as stream:
    main(stream)

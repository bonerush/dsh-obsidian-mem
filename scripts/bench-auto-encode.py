"""CPU-only semantic controls for fixed automatic quotes. Public inputs only."""
from hashlib import sha256
import json
from pathlib import Path
import runpy
import sys
from time import perf_counter

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

helper = runpy.run_path(str(Path(__file__).with_name('bench-context-encoder.py')))


def compare(model, source):
    """Keep each original quote in position zero. Labels never enter the encoder."""
    payload = source.read_bytes()
    data = json.loads(payload)
    name = model.name
    files = json.loads(helper['MANIFEST'].read_text())[name]
    start = perf_counter()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(
        helper['verified_bytes'](model, files[0]), options, providers=['CPUExecutionProvider']
    )
    tokenizer = Tokenizer.from_str(helper['verified_bytes'](model, files[1]).decode())
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id('<pad>') or 0)
    tokenizer.enable_truncation(max_length=512)
    args = (tokenizer, session, name == 'multilingual-e5-small')
    ready = perf_counter()
    docs = helper['encode'](data['windows'], *args, False)
    split = perf_counter()
    queries = helper['encode']([row['question'] for row in data['rows']], *args, True)
    lookup = perf_counter()
    output = []
    for q, row in zip(queries, data['rows'], strict=True):
        output.append([(docs[slot] @ q).tolist() if slot else [] for slot in row['slots']])
    return {
        'model': name, 'files': files,
        'fingerprint': sha256(payload.removesuffix(b'\n')).hexdigest(),
        'versions': {'ort': ort.__version__, 'numpy': np.__version__},
        'seconds': {'load': ready - start, 'index': split - ready,
                    'query': lookup - split, 'rank': perf_counter() - lookup},
        'scores': output,
    }


if __name__ == '__main__':
    root, cache = map(Path, sys.argv[1:3])
    for corpus in sys.argv[3:]:
        result = compare(root, cache / (corpus + '.input.json'))
        with (cache / (corpus + '.' + root.name + '.json')).open('x', encoding='utf-8') as handle:
            json.dump(result, handle, allow_nan=False)
        print(corpus, root.name, result['seconds'], flush=True)

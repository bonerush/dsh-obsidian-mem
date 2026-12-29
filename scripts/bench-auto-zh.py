"""Materialize the development split deterministically in a private temporary directory."""
import hashlib
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq


def convert(root):
    path = root / 'chinese-squad2.parquet'
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != 'c74c4f811ba6f4e40a69424e40d070bf4773e26f5a006a64993a61aae4984abc':
        raise ValueError('Use the pinned bilingual validation split')
    rows = pq.read_table(path, columns=['id', 'question', 'context', 'answers', 'is_impossible'],
                         use_threads=False).to_pylist()
    with (root / 'zh-squad.json').open('x', encoding='utf-8') as out:
        for row in rows:
            if row.pop('is_impossible') != (not row['answers']['text']):
                raise ValueError('Inconsistent answer label')
            out.write(json.dumps(row, sort_keys=True, ensure_ascii=False) + '\n')
    print('Converted', len(rows), 'questions')


if __name__ == '__main__':
    convert(Path(sys.argv[1]))

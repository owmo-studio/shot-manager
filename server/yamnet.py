"""Run Google's YAMNet SavedModel through Homebrew's TensorFlow C API."""
import csv
import ctypes as ct
import json
import subprocess
import sys
from pathlib import Path

library, model, *audio = sys.argv[1:]
lib = ct.CDLL(library)
pointer, integer, string, length = ct.c_void_p, ct.c_int, ct.c_char_p, ct.c_int64
ptr = ct.POINTER


class Output(ct.Structure):
    _fields_ = [('operation', pointer), ('index', integer)]


def api(name, result, *args):
    call = getattr(lib, 'TF_' + name)
    call.restype, call.argtypes = result, args
    return call


graph = api('NewGraph', pointer)()
options = api('NewSessionOptions', pointer)()
status = api('NewStatus', pointer)()
code = api('GetCode', integer, pointer)
message = api('Message', string, pointer)


def check():
    if code(status):
        raise RuntimeError(message(status).decode())


session = api('LoadSessionFromSavedModel', pointer, pointer, pointer, string, ptr(string),
              integer, pointer, pointer, pointer)(options, None, model.encode(),
                                                  (string * 1)(b'serve'), 1, graph, None, status)
check()
operation = api('GraphOperationByName', pointer, pointer, string)
waveform = operation(graph, b'serving_default_waveform')
scores = operation(graph, b'StatefulPartitionedCall')
with (Path(model) / 'assets/yamnet_class_map.csv').open() as label_file:
    labels = [row['display_name'] for row in csv.DictReader(label_file)]
if not waveform or not scores or len(labels) != 521:
    raise ValueError('Unexpected YAMNet signature or class map')

allocate = api('AllocateTensor', pointer, integer, ptr(length), integer, ct.c_size_t)
data = api('TensorData', pointer, pointer)
dimension = api('Dim', length, pointer, integer)
release = api('DeleteTensor', None, pointer)
run = api('SessionRun', None, pointer, pointer, ptr(Output), ptr(pointer), integer,
          ptr(Output), ptr(pointer), integer, ptr(pointer), integer, pointer, pointer)


def classify(raw, offset):
    samples = len(raw) // 4
    tensor = allocate(1, (length * 1)(samples), 1, len(raw))
    answer = (pointer * 1)()
    try:
        ct.memmove(data(tensor), raw, len(raw))
        run(session, None, (Output * 1)(Output(waveform, 0)), (pointer * 1)(tensor), 1,
            (Output * 1)(Output(scores, 0)), answer, 1, None, 0, None, status)
        check()
        steps, classes = dimension(answer[0], 0), dimension(answer[0], 1)
        if classes != len(labels) or steps < 1:
            raise ValueError('Invalid YAMNet score dimensions')
        values = (ct.c_float * (steps * classes)).from_address(data(answer[0]))
        for step in range(steps):
            start = step * 7680
            window = raw[start * 4:(start + 15600) * 4]
            if not window.strip(b'\0'):
                continue
            row = values[step * classes:(step + 1) * classes]
            top = sorted(range(classes), key=row.__getitem__, reverse=True)[:4]
            if not any(row[i] >= .18 and labels[i] not in ('Speech', 'Silence') for i in top):
                continue
            yield {'startMs': round((offset + start) / 16),
                   'endMs': round((offset + min(samples, start + 15600)) / 16),
                   'labels': [{'label': labels[i], 'score': round(row[i], 4)} for i in top if row[i] >= .05]}
    finally:
        release(tensor)
        if answer[0]:
            release(answer[0])


if not audio:
    list(classify(bytes(15600 * 4), 0))  # Exercise actual inference during enable.
else:
    # Each batch includes the overlap needed for its last complete model window.
    with subprocess.Popen(['ffmpeg', '-nostdin', '-v', 'error', '-i', audio[0], '-map', '0:a:0',
                           '-ar', '16000', '-f', 'f32le', '-'], stdout=subprocess.PIPE) as decoder:
        hop = 7680
        advance = 20 * hop
        size = (advance + 15600 - hop) * 4
        raw = decoder.stdout.read(size)
        offset = 0
        while raw:
            if raw.strip(b'\0'):
                for observation in classify(raw, offset):
                    print(json.dumps(observation))
            if len(raw) < size:
                break
            following = decoder.stdout.read(advance * 4)
            if not following:
                break
            raw = raw[advance * 4:] + following
            offset += advance
        if decoder.wait():
            raise RuntimeError('Could not decode analysis audio')

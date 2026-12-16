"""Transcribe dialogue for the Shot Manager Worker with WhisperX.

Usage: whisperx-transcribe.py <WhisperX home> <16 kHz mono 16-bit WAV> <output JSON>

Runs offline from the models that setup-resources.py installed into the WhisperX home:
faster-whisper small.en for recognition, then wav2vec2 forced alignment for word start and end times.
Times in the output are integer milliseconds from the first sample of the WAV.
"""
import json
import math
import os
import sys
from importlib import metadata
from pathlib import Path


def main():
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    home, wav, output = (Path(argument) for argument in sys.argv[1:])
    models = home / 'models'
    # Never reach the network. The installer verified every model this run loads.
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    os.environ['TORCH_HOME'] = str(models / 'torch')

    import wave
    import numpy as np
    with wave.open(str(wav)) as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2 or source.getframerate() != 16000:
            raise SystemExit('WhisperX input must be 16 kHz mono 16-bit PCM.')
        audio = np.frombuffer(source.readframes(source.getnframes()), dtype=np.int16).astype(np.float32) / 32768

    import whisperx
    segments = []
    if len(audio):
        # Leave cores for the vision model, which can run on the same Mac.
        model = whisperx.load_model(str(models / 'faster-whisper-small.en'), device='cpu', compute_type='int8',
                                    language='en', local_files_only=True, threads=4)
        recognized = model.transcribe(audio, batch_size=8, language='en')['segments']
        del model
        if recognized:
            align_model, align_metadata = whisperx.load_align_model('en', 'cpu', model_dir=str(models / 'torch'))
            segments = whisperx.align(recognized, align_model, align_metadata, audio, 'cpu',
                                      return_char_alignments=False)['segments']

    def finite(value):
        return value is not None and math.isfinite(float(value))

    def ms(value):
        return max(0, round(float(value) * 1000)) if finite(value) else None

    result = {'engine': 'whisperx', 'version': metadata.version('whisperx'), 'segments': [{
        'startMs': ms(segment.get('start')), 'endMs': ms(segment.get('end')), 'text': segment['text'].strip(),
        'words': [{'text': word['word'], 'startMs': ms(word.get('start')), 'endMs': ms(word.get('end')),
                   'score': round(float(word['score']), 3) if finite(word.get('score')) else None}
                  for word in segment.get('words', [])],
    } for segment in segments if segment.get('text', '').strip()]}
    with open(output, 'x', encoding='utf-8') as target:
        json.dump(result, target, ensure_ascii=False)


if __name__ == '__main__':
    main()

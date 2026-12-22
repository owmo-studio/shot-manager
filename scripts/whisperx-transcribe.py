"""Transcribe dialogue for the Shot Manager Worker with WhisperX.

Usage: whisperx-transcribe.py <WhisperX home> <16 kHz mono 16-bit WAV> <output JSON>
       whisperx-transcribe.py --tracks <output JSON> <16 kHz 16-bit WAV>...

Runs offline from the models that setup-resources.py installed into the WhisperX home:
faster-whisper small.en for recognition, then wav2vec2 forced alignment for word start and end times.
Times in the output are integer milliseconds from the first sample of the WAV.

With --tracks it says what each channel holds instead, without transcribing. Give one WAV per audio stream,
all the same length. Channels are numbered from 1 across the streams. Each is silent, a copy of an earlier
track, speech, or another sound.
"""
import json
import math
import os
import sys
from importlib import metadata
from pathlib import Path


RATE = 16000
SILENT_PEAK_DB = -60
MIN_SPEECH_SECONDS = 0.4


def label_tracks(output, paths):
    import wave
    import numpy as np
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    channels = []
    for stream, path in enumerate(paths):
        with wave.open(str(path)) as source:
            if source.getsampwidth() != 2 or source.getframerate() != RATE:
                raise SystemExit('Track WAVs must be 16 kHz 16-bit PCM.')
            count = source.getnchannels()
            samples = np.frombuffer(source.readframes(source.getnframes()), dtype=np.int16).reshape(-1, count)
        channels += [(stream, channel, samples[:, channel]) for channel in range(count)]

    def load(track):
        return channels[track][2].astype(np.float32) / 32768

    def delay(first, second):
        """Samples by which second trails first, up to 50 ms, from the loudest 16 s of second."""
        size, reach = min(len(first), len(second), 16 * RATE), RATE // 20
        energy = np.add.reduceat(second ** 2, np.arange(0, len(second), RATE))
        start = min(max(0, (int(np.argmax(energy)) - 8) * RATE), len(second) - size)
        length = 1 << (2 * size - 1).bit_length()
        cross = np.fft.irfft(np.fft.rfft(second[start:start + size], length) * np.conj(np.fft.rfft(first[start:start + size], length)), length)
        near = np.concatenate([cross[-reach:], cross[:reach + 1]])
        return int(np.argmax(np.abs(near))) - reach

    def windows(audio):
        """Whole seconds, one per row. A clip shorter than a second is one row."""
        size = RATE if len(audio) >= RATE else max(1, len(audio))
        return audio[:len(audio) // size * size].reshape(-1, size)

    def spectrum(rows):
        """The level in dB of 24 bands from 100 Hz to 7 kHz, for each row."""
        size = rows.shape[1]
        power = np.abs(np.fft.rfft(rows * np.hanning(size), axis=1)) ** 2
        edges = np.unique(np.clip((np.geomspace(100, 7000, 25) * size / RATE).astype(int), 1, power.shape[1] - 1))
        return 10 * np.log10(np.add.reduceat(power, edges, axis=1)[:, :-1] + 1e-9)

    def same_recording(first, second, speech):
        """Whether second holds nothing that first lacks.

        Each second of second that is not near silence must match first: either the waveform is the same, at any
        level and with clipping, or the two hear the same thing through different microphones, with a steady
        difference in level and a similar spectrum. The second test only applies to speech, given as a mask of
        seconds. A second that is much louder than first explains, such as another person's voice, always differs.
        """
        shift = delay(first, second)
        if shift > 0:
            first, second = first[:-shift], second[shift:]
        elif shift < 0:
            first, second = first[-shift:], second[:shift]
        a, b = windows(first), windows(second)
        level_a, level_b = (10 * np.log10(np.mean(rows ** 2, axis=1) + 1e-12) for rows in (a, b))
        active = level_b > max(-65, float(np.max(level_b)) - 35)
        if speech is not None:
            active &= speech[:len(active)]
        if not active.any():
            return False
        a, b, difference = a[active], b[active], (level_b - level_a)[active]
        centred_a, centred_b = a - a.mean(axis=1, keepdims=True), b - b.mean(axis=1, keepdims=True)
        waveform = np.abs(np.sum(centred_a * centred_b, axis=1)) / (np.linalg.norm(centred_a, axis=1) * np.linalg.norm(centred_b, axis=1) + 1e-9)
        same = waveform >= 0.8
        offset = np.abs(difference - np.median(difference))
        if speech is not None and not same.all():
            left, right = spectrum(a), spectrum(b)
            left, right = left - left.mean(axis=1, keepdims=True), right - right.mean(axis=1, keepdims=True)
            shape = np.sum(left * right, axis=1) / (np.linalg.norm(left, axis=1) * np.linalg.norm(right, axis=1) + 1e-9)
            same |= (offset <= 6) & (shape >= 0.8)
        louder = ~same & (difference - np.median(difference) > 6)
        return not louder.any() and bool(np.mean(same) >= 0.95)

    tracks, distinct, masks = [], [], {}
    for index, (stream, channel, samples) in enumerate(channels):
        audio = load(index)
        peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
        entry = {'track': index + 1, 'stream': f'0:a:{stream}', 'channel': channel, 'holds': 'silent', 'copyOf': None,
                 'peakDb': round(20 * math.log10(peak), 1) if peak else None, 'speechMs': 0}
        tracks.append(entry)
        if entry['peakDb'] is None or entry['peakDb'] <= SILENT_PEAK_DB:
            continue
        # The same waveform needs no speech check, so the usual safety track costs almost nothing.
        copy = next((other for other in distinct if same_recording(load(other), audio, None)), None)
        if copy is None:
            # A track recorded low is raised by at most 20 dB, so its noise is not taken for speech.
            spans = get_speech_timestamps(audio * min(10, 0.7 / peak), VadOptions(min_speech_duration_ms=250, speech_pad_ms=0))
            seconds = sum(span['end'] - span['start'] for span in spans) / RATE
            if seconds >= MIN_SPEECH_SECONDS:
                mask = np.zeros(len(audio) // RATE + 1, dtype=bool)
                for span in spans:
                    mask[span['start'] // RATE:span['end'] // RATE + 1] = True
                masks[index] = mask
                entry['speechMs'] = round(seconds * 1000)
                copy = next((other for other in distinct if other in masks and same_recording(load(other), audio, mask)), None)
            if copy is None:
                entry['holds'] = 'speech' if index in masks else 'sound'
                distinct.append(index)
                continue
        entry['holds'], entry['copyOf'] = 'copy', copy + 1
    with open(output, 'x', encoding='utf-8') as target:
        json.dump({'tracks': tracks}, target)


def main():
    if len(sys.argv) >= 4 and sys.argv[1] == '--tracks':
        return label_tracks(Path(sys.argv[2]), [Path(argument) for argument in sys.argv[3:]])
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

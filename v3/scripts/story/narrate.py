"""Generate voice, lightly scored soundtrack and scene timing locally."""
import json
from pathlib import Path
import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

model = Kokoro("kokoro-v1.0.onnx", "voices-v1.0.bin")
voice = "af_heart"
scenes, clips = [], []
rate = 24000
script = Path(__file__).with_name("story.txt").read_text().strip().split("\n\n")
for n, paragraph in enumerate(script):
    parts = [np.zeros(int(rate * .5))]
    cues = []
    for text in paragraph.splitlines():
        samples, sr = model.create(text.replace("QA", "Q A"), voice=voice, speed=.88, lang="en-us")
        assert sr == rate
        start = sum(map(len, parts)) / rate
        cues.append(dict(text=text, start=start, end=start+len(samples)/rate))
        parts.extend([samples, np.zeros(int(rate * .47))])
    hold = 1.65 if n == len(script)-1 else .4
    parts.append(np.zeros(round(rate*hold)))
    clip = np.concatenate(parts)
    clips.append(clip)
    scenes.append(dict(cues=cues, length=len(clip)/rate))
    print(n, scenes[-1]["length"], flush=True)
Path("scenes.json").write_text(json.dumps(scenes))
speech = np.concatenate(clips)
sf.write("speech.wav", speech, rate)

# Soft electric piano chords under the narration, timed to scene changes.
music = np.zeros(len(speech))
chords = [(50,57,64,66), (47,54,62,69), (43,50,59,66), (45,52,59,64)]
offset = 0
for i, clip in enumerate(clips):
    notes = chords[0 if i == len(clips)-1 else (i-1) % 4]
    for j, note in enumerate(notes):
        start = offset + int(rate * (.09*j if i!=6 else .35*j))
        end = min(len(music), start+rate*6)
        t = np.arange(end-start)/rate
        phase = 2*np.pi*440*2**((note-69)/12)*t
        env = (1-np.exp(-18*t))*np.exp(-.77*t)*np.minimum(1,(t[-1]-t)*3)
        music[start:end] += env*(np.sin(phase)+.22*np.sin(2.005*phase)+.1*np.sin(3*phase))
    offset += len(clip)
mix = speech + music * (.085*speech.std()/music.std())
sf.write('voice.wav', .95*mix/np.max(np.abs(mix)), rate)

import { describe, expect, it } from 'vitest';
import * as alphaTab from '@coderline/alphatab';
import type Anthropic from '@anthropic-ai/sdk';
import { DRUM_TUNING, TUNING_PRESETS, barStatus, drumLane, newSongDoc, type DocTrack, type SongDoc } from '../shared/editor/doc.ts';
import { typeFret, type Cursor } from '../shared/editor/commands.ts';
import { docToTex } from '../shared/editor/tex.ts';
import { scoreToDoc } from '../shared/editor/fromScore.ts';
import {
  MAX_RIFF_BARS,
  MAX_SONG_TRACKS,
  RIFF_SCHEMA,
  applyRiff,
  asciiTab,
  buildRiffRequest,
  describeUsage,
  usageMeter,
  describeWritten,
  riffFromAnswer,
  riffRequestProblem,
  riffAsk,
  riffQuestion,
  riffReference,
  MAX_REFERENCE_BARS,
  RIFF_SYSTEM_PROMPT,
  riffUserContent,
  songText,
  MAX_SONG_CHARS,
  type AiBeat,
  type AiPart,
  type AiRiff,
  type RiffRequest,
} from '../shared/editor/assistant.ts';
import { RIFF_MODEL, RiffAssistant, askClaude } from '../server/assistant.ts';
import type { RiffEvent } from '../shared/editor/riffStream.ts';
import type { FretlaneCloud } from '../server/cloud.ts';
import { HttpError } from '../server/library.ts';

const GUITAR: DocTrack = { name: 'Guitar', kind: 'guitar', sound: 'distortionguitar', tuning: TUNING_PRESETS.find((p) => p.id === 'guitar-drop-d')!.tuning };
const BASS: DocTrack = { name: 'Bass', kind: 'bass', sound: 'electricbassfinger', tuning: TUNING_PRESETS.find((p) => p.id === 'bass-standard')!.tuning };
const DRUMS: DocTrack = { name: 'Drums', kind: 'drums', sound: 'percussion', tuning: DRUM_TUNING };
const START: Cursor = { track: 0, bar: 0, beat: 0, string: 6 };

function song(tracks: DocTrack[] = [GUITAR], bars = 4): SongDoc {
  return newSongDoc({ title: 'Riffs', artist: 'Me', tempo: 140, ts: [4, 4], tracks, bars });
}

/** A song with notes on the low string in the given bars of track 0. */
function withNotes(doc: SongDoc, bars: number[], track = 0): SongDoc {
  for (const bar of bars) doc = typeFret(doc, { ...START, track, bar, string: doc.tracks[track].tuning.length }, bar + 1, { duration: 4 }).doc;
  return doc;
}

const note = (string: number, fret: number, techniques: AiPart['bars'][number]['beats'][number]['notes'][number]['techniques'] = []) => ({ string, fret, drum: 'none', techniques });
const hit = (...drums: string[]) => drums.map((drum) => ({ string: 0, fret: 0, drum, techniques: [] }));
const beat = (duration: AiBeat['duration'], notes: AiBeat['notes'], more: Partial<AiBeat> = {}): AiBeat => ({ duration, dotted: false, triplet: false, notes, ...more });

/** Eight eighth notes on string 6 (one 4/4 bar). */
function eighths(frets: number[], string = 6): AiPart['bars'][number] {
  return { beats: frets.map((fret) => beat(8, [note(string, fret)])) };
}
/** A rock beat: kick + hat, hat, snare + hat, hat … */
function rockBar(): AiPart['bars'][number] {
  return { beats: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => beat(8, hit(...(i % 4 === 0 ? ['kick', 'closedHiHat'] : i % 4 === 2 ? ['snare', 'closedHiHat'] : ['closedHiHat'])))) };
}
const part = (track: number, instrument: AiPart['instrument'], bars: AiPart['bars'], name = ''): AiPart => ({ track, instrument, name, bars });
const answer = (...parts: AiPart[]): AiRiff => ({ question: '', style: '', explanation: 'ok', parts });

function parse(tex: string): alphaTab.model.Score {
  const importer = new alphaTab.importer.AlphaTexImporter();
  importer.initFromString(tex, new alphaTab.Settings());
  return importer.readScore();
}

describe('riff requests', () => {
  it('sends the whole song: structure, every track, every bar, with repeats and rests shortened', () => {
    let doc = withNotes(song([GUITAR, BASS, DRUMS], 6), [1, 2]);
    doc = typeFret(doc, { track: 2, bar: 1, beat: 0, string: drumLane('kick') }, 0, { duration: 4 }).doc;
    doc = { ...doc, bars: doc.bars.map((b, i) => (i === 3 ? { ...b, tracks: [...doc.bars[2].tracks] } : i === 4 ? { ...b, section: 'Chorus', ts: [3, 4] as [number, number] } : b)) };
    doc.bars[5] = { ...doc.bars[2], ts: [3, 4] };
    const text = songText(doc);
    expect(text).toContain('Song: "Riffs" by Me. 6 bars. Tempo: 140 BPM. Time signature: 4/4.');
    expect(text).toContain('Structure:\nBar 5: section "Chorus", time signature 3/4');
    expect(text).toContain('Track 1 "Guitar": guitar, 6 strings, sound "distortionguitar", tuning (highest string first): string 1 = E4');
    expect(text).toContain('string 6 = D2');
    expect(text).toContain('Track 2 "Bass": bass, 4 strings');
    expect(text).toMatch(/Track 3 "Drums": drums \(crash, ride, .*kick\)/);
    // Every bar of every track, empty ones too; repeats point at the bar they repeat.
    expect(text).toContain('Track 1 "Guitar" (guitar), bar by bar:\nBar 1: rest\nBar 2: s6f2 1/4 | rest 1/2 dotted\nBar 3: s6f3 1/4 | rest 1/2 dotted\nBar 4: same as bar 3\nBar 5: rest\nBar 6: s6f3 1/4 | rest 1/2 dotted\n');
    expect(text).toContain('Track 2 "Bass" (bass), bar by bar:\nBars 1–6: rest');
    expect(text).toContain('Track 3 "Drums" (drums), bar by bar:\nBar 1: rest\nBar 2: kick 1/4');
  });

  it('merges a run of repeated bars into one line', () => {
    let doc = withNotes(song([GUITAR], 6), [0]);
    doc = { ...doc, bars: doc.bars.map((b, i) => (i > 0 && i < 4 ? { ...b, tracks: doc.bars[0].tracks } : b)) };
    expect(songText(doc)).toContain('Bar 1: s6f1 1/4 | rest 1/2 dotted\nBars 2–4: same as bar 1\nBars 5–6: rest');
  });

  it('keeps a very long song to the bars around the focus, and says so', () => {
    let doc = song([GUITAR], 1500);
    doc = { ...doc, bars: doc.bars.map((b, i) => ({ ...b, tracks: [Array.from({ length: 16 }, (_, j) => ({ duration: 16 as const, notes: [{ string: 1 + ((i + j) % 6), fret: (i * 7 + j) % 13 }] }))] })) };
    const text = songText(doc, 700);
    expect(text.length).toBeLessThanOrEqual(MAX_SONG_CHARS);
    const shown = /Only bars (\d+)–(\d+) are shown/.exec(text)!;
    expect(Number(shown[1])).toBeLessThanOrEqual(701);
    expect(Number(shown[2])).toBeGreaterThanOrEqual(701);
    expect(text).toContain(`Bar ${shown[1]}:`);
    expect(text).not.toContain('\nBar 1:');
  });

  it('focuses on the selected bars as tab on every track with notes there', () => {
    let doc = withNotes(song([GUITAR, BASS, DRUMS]), [1, 2]);
    doc = typeFret(doc, { track: 2, bar: 1, beat: 0, string: drumLane('kick') }, 0, { duration: 4 }).doc;
    const req = buildRiffRequest(doc, 0, { mode: 'improve', range: { from: 2, to: 1 }, prompt: ' heavier ' });
    expect(req.mode).toBe('improve');
    expect(req.bars).toBe(2);
    expect(req.song).toBe(songText(doc, 1));
    expect(req.focus).toContain('The guitarist is on track 1 "Guitar" and selected bars 2–3:');
    expect(req.focus).toContain('Track 1 "Guitar", bars 2–3:');
    expect(req.focus).toContain('Track 3 "Drums": Bar 2: kick 1/4');
    // The bass has nothing there, so it isn't in the focus.
    expect(req.focus).not.toContain('Track 2 "Bass"');
    const tabLines = req.focus.split('\n').filter((l) => /^[A-Ga-g]b?#? *\|/.test(l));
    expect(tabLines).toHaveLength(6);
    expect(tabLines[0].startsWith('e ')).toBe(true);
    expect(tabLines[5]).toMatch(/^D +\|-2.*\|-3/);
    expect(riffRequestProblem(req)).toBeNull();
    expect(riffAsk(req)).toContain('Every part you write has exactly 2 bars.');
    expect(riffAsk(req)).toContain('heavier');
    // The song goes first and is cached; the question follows.
    const content = riffUserContent(req);
    expect(content).toEqual([
      { type: 'text', text: req.song, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: riffAsk(req) },
    ]);
  });

  it('for a new part, names where it goes and shows what comes just before it', () => {
    const empty = buildRiffRequest(song(), 0, { mode: 'generate', at: 0, bars: 4, prompt: 'a doom riff' });
    expect(empty.focus).toContain('The new part starts at bar 1');
    expect(empty.focus).toContain('Nothing has been written before it yet.');
    expect(empty.bars).toBe(4);
    const doc = withNotes(song([GUITAR, BASS], 6), [2, 3], 1);
    const req = buildRiffRequest(doc, 0, { mode: 'generate', at: 5, bars: 2, prompt: 'answer it' });
    expect(req.focus).toContain('The new part starts at bar 6');
    expect(req.focus).toContain('Just before it (bars 3–4):');
    // The bass has the notes; the guitar the user is on is shown too, even though it's empty.
    expect(req.focus).toContain('Track 2 "Bass", bars 3–4:');
    expect(req.focus).toContain('Track 1 "Guitar", bars 3–4:');
    expect(riffAsk(req)).toContain('Write something new of exactly 2 bars per part.');
    expect(buildRiffRequest(doc, 0, { mode: 'generate', at: 6, bars: 1, prompt: 'x' }).focus).toContain('added after the last bar (bar 6)');
  });

  it('refuses requests that are malformed or too big', () => {
    const ok: RiffRequest = { mode: 'generate', prompt: 'riff', bars: 2, song: 'Song', focus: 'Bar 1' };
    expect(riffRequestProblem(ok)).toBeNull();
    expect(riffRequestProblem(null)).toMatch(/Missing/);
    expect(riffRequestProblem({ ...ok, mode: 'solo' })).toMatch(/mode/);
    expect(riffRequestProblem({ ...ok, prompt: '  ' })).toMatch(/Describe/);
    expect(riffRequestProblem({ ...ok, mode: 'improve', prompt: '' })).toBeNull();
    expect(riffRequestProblem({ ...ok, bars: MAX_RIFF_BARS + 1 })).toMatch(/bars/);
    expect(riffRequestProblem({ ...ok, bars: 1.5 })).toMatch(/bars/);
    expect(riffRequestProblem({ ...ok, prompt: 'x'.repeat(601) })).toMatch(/600/);
    expect(riffRequestProblem({ ...ok, focus: 'x'.repeat(24_001) })).toMatch(/fewer bars/);
    expect(riffRequestProblem({ ...ok, song: 'x'.repeat(MAX_SONG_CHARS + 1) })).toMatch(/too long/);
    expect(riffRequestProblem({ ...ok, song: '' })).toMatch(/too long/);
  });

  it('sends bars marked as a style reference, from this song or another, at the end of the focus', () => {
    const other = { ...withNotes(song([GUITAR, BASS], 12), [1, 2, 3], 1), title: 'Doom', artist: 'Me' };
    const ref = riffReference(other, { from: 1, to: 11 })!;
    // At most MAX_REFERENCE_BARS bars, and only the tracks that play there.
    expect(ref.bars).toBe(MAX_REFERENCE_BARS);
    expect(ref.label).toBe('bars 2–9 of "Doom" by Me');
    expect(ref.text).toContain('Style reference: the guitarist marked bars 2–9 of "Doom" by Me');
    expect(ref.text).toContain("don't copy it");
    expect(ref.text).toContain('Track 2 "Bass", bars 2–9:');
    expect(ref.text).not.toContain('Track 1 "Guitar"');
    expect(riffReference(other, { from: 8, to: 9 })).toBeNull();

    const doc = withNotes(song(), [0, 1]);
    const gen = buildRiffRequest(doc, 0, { mode: 'generate', at: 2, bars: 2, prompt: 'like this', reference: ref });
    expect(gen.focus.endsWith(ref.text)).toBe(true);
    expect(gen.focus).toContain('Just before it');
    const imp = buildRiffRequest(doc, 0, { mode: 'improve', range: { from: 0, to: 1 }, prompt: '', reference: ref });
    expect(imp.focus.endsWith(ref.text)).toBe(true);
    expect(riffRequestProblem(imp)).toBeNull();
    // Without one, nothing changes.
    expect(buildRiffRequest(doc, 0, { mode: 'generate', at: 2, bars: 2, prompt: 'x', reference: null }).focus).not.toContain('Style reference');
  });

  it('asks about an unclear style only when the editor can show the question, and only once', () => {
    const doc = withNotes(song(), [1]);
    const req = buildRiffRequest(doc, 0, { mode: 'generate', at: 3, bars: 2, prompt: 'in the style of Metallica' });
    expect(req.canAsk).toBe(true);
    expect(riffAsk(req)).not.toMatch(/question/i);
    // An older app can't show a question: Claude is told to write and say what it assumed.
    const { canAsk: _, ...older } = req;
    expect(riffAsk(older)).toContain("This editor can't show a question: write the parts");
    // The answer to the question: the first words stay the request, and Claude may not ask again.
    const answered: RiffRequest = { ...req, prompt: 'the early albums', earlier: { prompt: req.prompt, question: 'Early or late Metallica?' } };
    expect(riffRequestProblem(answered)).toBeNull();
    expect(riffAsk(answered)).toContain('What the guitarist asked: in the style of Metallica\nYou asked them: Early or late Metallica?\nTheir answer: the early albums\nDon\'t ask another question');
    // "Let it decide": no answer, which is fine because the request is in `earlier`.
    const decide = { ...answered, prompt: '' };
    expect(riffRequestProblem(decide)).toBeNull();
    expect(riffAsk(decide)).toContain('Their answer: (none: they want you to decide.');
    expect(riffRequestProblem({ ...answered, earlier: { prompt: 'x', question: '' } })).toMatch(/earlier/);
    expect(riffRequestProblem({ ...answered, earlier: { prompt: 'x', question: 'q'.repeat(601) } })).toMatch(/earlier/);
    expect(riffRequestProblem({ ...req, canAsk: 'yes' })).toMatch(/canAsk/);
    expect(RIFF_SYSTEM_PROMPT).toContain("Don't make a style up.");
    expect(riffQuestion({ ...answer(), question: '  Which era?  ' })).toBe('Which era?');
    expect(riffQuestion(answer())).toBe('');
    expect(riffQuestion(null)).toBe('');
  });

  it('has a schema structured outputs accepts: every object closed and fully required', () => {
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as { type?: string; properties?: Record<string, unknown>; required?: readonly string[]; additionalProperties?: unknown; items?: unknown };
      if (n.type === 'object') {
        expect(n.additionalProperties).toBe(false);
        expect([...(n.required ?? [])].sort()).toEqual(Object.keys(n.properties ?? {}).sort());
      }
      Object.values(n.properties ?? {}).forEach(walk);
      walk(n.items);
    };
    walk(RIFF_SCHEMA);
  });
});

describe('riffFromAnswer', () => {
  const at0 = { at: 0 };

  it('keeps a correct single-part riff as it is, on the existing track', () => {
    const r = riffFromAnswer({ explanation: ' A chug. ', parts: [part(1, 'guitar', [eighths([0, 0, 3, 0, 0, 5, 3, 0])])] }, song(), at0);
    expect(r.explanation).toBe('A chug.');
    // An older website's answer has no style; a newer one's comes through trimmed.
    expect(r.style).toBe('');
    expect(riffFromAnswer({ ...answer(part(1, 'guitar', [eighths([0, 0, 3, 0, 0, 5, 3, 0])])), style: ' thrash chug ' }, song(), at0).style).toBe('thrash chug');
    expect(r.fixes).toEqual([]);
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0].track).toBe(0);
    expect(r.parts[0].bars[0][2]).toEqual({ duration: 8, notes: [{ string: 6, fret: 3 }] });
  });

  it('drops notes the instrument cannot play and doubled strings, and says so', () => {
    const r = riffFromAnswer(
      answer(part(1, 'guitar', [{ beats: [beat(2, [note(7, 0), note(6, 25), note(5, 2), note(5, 4)]), beat(2, [note(1, 12, ['vibrato', 'bogus' as never])])] }])),
      song(),
      at0,
    );
    expect(r.parts[0].bars[0][0].notes).toEqual([{ string: 5, fret: 2 }]);
    expect(r.parts[0].bars[0][1].notes).toEqual([{ string: 1, fret: 12, vibrato: true }]);
    expect(r.fixes).toEqual(["3 notes that didn't fit the instrument were left out."]);
  });

  it('fills a short bar with rests, cuts a long one, and fits each bar to the bar it goes into', () => {
    const short = { beats: eighths([0, 3, 5]).beats };
    const long = { beats: [...eighths([0, 0, 0, 0, 0, 0, 0, 0]).beats, ...eighths([7, 7]).beats] };
    const r = riffFromAnswer(answer(part(1, 'guitar', [short, long])), song(), at0);
    const doc = { ...song(), bars: r.parts[0].bars.map((v) => ({ ts: [4, 4] as [number, number], tracks: [v] })) };
    expect(barStatus(doc, 0, 0).diff).toBe(0);
    expect(barStatus(doc, 0, 1).diff).toBe(0);
    expect(r.parts[0].bars[1].every((b) => b.notes[0]?.fret === 0)).toBe(true);
    expect(r.fixes).toContain("2 bars didn't add up and were trimmed or filled with rests.");
    const waltz = newSongDoc({ title: 'W', artist: 'Me', tempo: 90, ts: [3, 4], tracks: [GUITAR], bars: 2 });
    expect(riffFromAnswer(answer(part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0])])), waltz, at0).parts[0].bars[0]).toHaveLength(6);
  });

  it('gives a tie the fret it holds, across bars, and drops a tie with nothing to hold', () => {
    const tie = (fret: number) => beat(2, [note(6, fret, ['tie'])]);
    const r = riffFromAnswer(
      answer(part(1, 'guitar', [{ beats: [tie(9), beat(2, [note(6, 5, ['dead'])])] }, { beats: [tie(0), beat(2, [note(6, 3, ['palmMute', 'hammer'])])] }])),
      song(),
      at0,
    );
    const bars = r.parts[0].bars;
    expect(bars[0][0].notes[0]).toEqual({ string: 6, fret: 9 });
    expect(bars[0][1].notes[0]).toEqual({ string: 6, fret: 5, dead: true });
    expect(bars[1][0].notes[0]).toEqual({ string: 6, fret: 5, tie: true });
    expect(bars[1][1].notes[0]).toEqual({ string: 6, fret: 3, hammer: true, palmMute: true });
  });

  it('writes drum parts as hits on the kit, ignoring strings, frets and techniques', () => {
    const r = riffFromAnswer(answer(part(0, 'drums', [{ beats: [beat(4, [...hit('kick', 'closedHiHat'), { string: 3, fret: 5, drum: 'snare', techniques: ['bend'] }, ...hit('cowbell', 'none', 'kick')]), beat(2, []), beat(4, hit('crash'))] }], 'Drums')), song(), at0);
    const p = r.parts[0];
    expect(p.track).toBeNull();
    expect(p.info).toMatchObject({ name: 'Drums', kind: 'drums', sound: 'percussion', tuning: DRUM_TUNING });
    expect(p.bars[0][0].notes).toEqual([drumLane('closedHiHat'), drumLane('snare'), drumLane('kick')].map((string) => ({ string, fret: 0 })));
    expect(p.bars[0][2].notes).toEqual([{ string: drumLane('crash'), fret: 0 }]);
    expect(r.fixes).toEqual(["3 notes that didn't fit the instrument were left out."]);
  });

  it('puts each part on a matching existing track, or a new one named by Claude with fitting defaults', () => {
    const doc = song([GUITAR, BASS]);
    const r = riffFromAnswer(
      answer(
        part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0])]),
        part(2, 'bass', [eighths([0, 0, 0, 0, 0, 0, 0, 0], 4)]),
        part(0, 'guitar', [eighths([7, 7, 7, 7, 7, 7, 7, 7], 4)], 'Harmony'),
        part(1, 'drums', [rockBar()], ''), // track 1 is a guitar: a drum part gets its own track
      ),
      doc,
      at0,
    );
    expect(r.parts.map((p) => [p.track, p.info.name, p.info.kind])).toEqual([
      [0, 'Guitar', 'guitar'],
      [1, 'Bass', 'bass'],
      [null, 'Harmony', 'guitar'],
      [null, 'Drums', 'drums'],
    ]);
    // A new guitar takes the song's guitar tuning and sound (drop D, distortion).
    expect(r.parts[2].info.tuning).toEqual(GUITAR.tuning);
    expect(r.parts[2].info.sound).toBe('distortionguitar');
  });

  it('gives every part the same number of bars, and at most the bars and parts allowed', () => {
    const r = riffFromAnswer(answer(part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0]), eighths([3, 3, 3, 3, 3, 3, 3, 3])]), part(0, 'drums', [rockBar()])), song(), at0);
    expect(r.parts.map((p) => p.bars.length)).toEqual([2, 2]);
    expect(r.parts[1].bars[1].every((b) => !b.notes.length)).toBe(true);
    const many = Array.from({ length: 10 }, () => eighths([0, 0, 0, 0, 0, 0, 0, 0]));
    expect(riffFromAnswer(answer(part(1, 'guitar', many)), song(), at0, 8).fixes[0]).toBe('Only the first 8 bars were kept.');
    const six = Array.from({ length: 6 }, (_, i) => part(0, 'guitar', [eighths([i, i, i, i, i, i, i, i])], `G${i}`));
    const capped = riffFromAnswer({ explanation: '', parts: six }, song(), at0);
    expect(capped.parts).toHaveLength(4);
    expect(capped.fixes).toContain('Only the first 4 parts were kept.');
    const full = song(Array.from({ length: MAX_SONG_TRACKS }, () => GUITAR));
    expect(riffFromAnswer(answer(part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0])]), part(0, 'drums', [rockBar()])), full, at0).fixes[0]).toMatch(/already has 8 tracks/);
  });

  it('refuses answers that are not riffs or have no notes', () => {
    expect(() => riffFromAnswer({ text: 'hi' }, song(), at0)).toThrow(/not a riff/);
    expect(() => riffFromAnswer({ explanation: '', bars: [] }, song(), at0)).toThrow(/not a riff/);
    expect(() => riffFromAnswer(answer(part(1, 'guitar', [{ beats: [beat(1, [])] }])), song(), at0)).toThrow(/without any notes/);
    expect(() => riffFromAnswer(answer({ ...part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0])]), instrument: 'piano' as never }), song(), at0)).toThrow(/without any notes/);
  });
});

describe('applyRiff', () => {
  const guitarRiff = (doc: SongDoc, n: number, target: { at?: number; replace?: { from: number; to: number } }) =>
    riffFromAnswer(answer(part(1, 'guitar', Array.from({ length: n }, (_, i) => eighths([i, i, i, i, i, i, i, i])))), doc, target);

  it('writes a new riff into empty bars from the cursor bar', () => {
    const doc = song();
    const e = applyRiff(doc, START, { at: 1 }, guitarRiff(doc, 2, { at: 1 }));
    expect(e.doc.bars).toHaveLength(4);
    expect(e.range).toEqual({ from: 1, to: 2 });
    expect(e.changedBar).toBe(1);
    expect(e.cursor).toMatchObject({ track: 0, bar: 1, beat: 0 });
    expect(e.doc.bars[1].tracks[0][0].notes[0].fret).toBe(0);
    expect(e.doc.bars[2].tracks[0][0].notes[0].fret).toBe(1);
    expect(doc.bars[1].tracks[0][0].notes).toEqual([]); // the old document is untouched (undo)
  });

  it('never writes over notes: a new riff is inserted before the next filled bar', () => {
    const doc = withNotes(song([GUITAR, BASS], 4), [2]);
    const e = applyRiff(doc, START, { at: 1 }, guitarRiff(doc, 3, { at: 1 }));
    expect(e.doc.bars).toHaveLength(6);
    expect(e.range).toEqual({ from: 1, to: 3 });
    expect(e.doc.bars[4].tracks[0][0].notes[0]).toEqual({ string: 6, fret: 3 }); // the old bar 3, moved along
    expect(e.doc.bars[2].tracks[1].every((b) => !b.notes.length)).toBe(true); // a new bar: rests on the bass
  });

  it('adds bars after the end of the song', () => {
    const doc = song([GUITAR], 2);
    const e = applyRiff(doc, START, { at: 2 }, guitarRiff(doc, 2, { at: 2 }));
    expect(e.doc.bars).toHaveLength(4);
    expect(e.range).toEqual({ from: 2, to: 3 });
  });

  it('improve replaces the selected bars on the written tracks and keeps the others', () => {
    let doc = withNotes(song([GUITAR, BASS], 4), [1, 2]);
    doc = typeFret(doc, { track: 1, bar: 1, beat: 0, string: 4 }, 5, { duration: 4 }).doc;
    const target = { replace: { from: 1, to: 2 } };
    const e = applyRiff(doc, START, target, guitarRiff(doc, 2, target));
    expect(e.doc.bars).toHaveLength(4);
    expect(e.range).toEqual({ from: 1, to: 2 });
    expect(e.doc.bars[1].tracks[0]).toHaveLength(8);
    expect(e.doc.bars[1].tracks[1][0].notes[0]).toEqual({ string: 4, fret: 5 });
  });

  it('improve with fewer bars than selected leaves rests; with more, inserts after the selection', () => {
    const doc = withNotes(song([GUITAR], 4), [0, 1, 2, 3]);
    const sel = { replace: { from: 1, to: 2 } };
    const fewer = applyRiff(doc, START, sel, guitarRiff(doc, 1, sel));
    expect(fewer.doc.bars[2].tracks[0].every((b) => !b.notes.length)).toBe(true);
    expect(fewer.range).toEqual({ from: 1, to: 2 });
    const one = { replace: { from: 1, to: 1 } };
    const more = applyRiff(doc, START, one, guitarRiff(doc, 2, one));
    expect(more.doc.bars).toHaveLength(5);
    expect(more.doc.bars[3].tracks[0][0].notes[0]).toEqual({ string: 6, fret: 3 });
  });

  it('adds new tracks for a bass line and drums under a selected riff, keeping the riff', () => {
    const doc = withNotes(song([GUITAR], 3), [0, 1]);
    const sel = { replace: { from: 0, to: 1 } };
    const riff = riffFromAnswer(answer(part(0, 'bass', [eighths([0, 0, 0, 0, 2, 2, 2, 2], 4), eighths([3, 3, 3, 3, 5, 5, 5, 5], 4)], 'Bass'), part(0, 'drums', [rockBar(), rockBar()], 'Drums')), doc, sel);
    const e = applyRiff(doc, { ...START, bar: 1 }, sel, riff);
    expect(e.doc.tracks.map((t) => `${t.name}:${t.kind}`)).toEqual(['Guitar:guitar', 'Bass:bass', 'Drums:drums']);
    expect(e.written).toEqual([{ track: 1, name: 'Bass', added: true }, { track: 2, name: 'Drums', added: true }]);
    expect(e.changedBar).toBe(0);
    expect(e.doc.bars).toHaveLength(3);
    // The guitar is untouched, the new tracks are filled in bars 1–2 and rest in bar 3.
    expect(e.doc.bars[0].tracks[0]).toEqual(doc.bars[0].tracks[0]);
    expect(e.doc.bars[0].tracks[1][4].notes).toEqual([{ string: 4, fret: 2 }]);
    expect(e.doc.bars[0].tracks[2][0].notes.map((n) => n.string)).toEqual([drumLane('closedHiHat'), drumLane('kick')]);
    expect(e.doc.bars[2].tracks[2].every((b) => !b.notes.length)).toBe(true);
    // The guitar wasn't written, so the cursor moves to the first new track, on its lowest string.
    expect(e.cursor).toMatchObject({ track: 1, bar: 0, string: 4 });
    expect(describeWritten(e.written, e.doc)).toBe('Bass (new track) and Drums (new track)');
    for (let b = 0; b < 3; b++) for (let t = 0; t < 3; t++) expect(barStatus(e.doc, t, b).diff).toBe(0);
  });

  it('a new riff with drums skips bars where the existing drum track already plays', () => {
    let doc = song([GUITAR, DRUMS], 4);
    doc = typeFret(doc, { track: 1, bar: 1, beat: 0, string: drumLane('kick') }, 0, { duration: 4 }).doc;
    const target = { at: 0 };
    const riff = riffFromAnswer(answer(part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0]), eighths([2, 2, 2, 2, 2, 2, 2, 2])]), part(2, 'drums', [rockBar(), rockBar()])), doc, target);
    const e = applyRiff(doc, START, target, riff);
    // Bar 1 is free on both tracks; bar 2 has a kick, so the second riff bar is inserted before it.
    expect(e.doc.bars).toHaveLength(5);
    expect(e.range).toEqual({ from: 0, to: 1 });
    expect(e.doc.bars[2].tracks[1][0].notes).toEqual([{ string: drumLane('kick'), fret: 0 }]);
    expect(e.cursor.track).toBe(0);
    expect(describeWritten(e.written, e.doc)).toBe('Guitar and Drums');
  });

  it('produces a song alphaTab can read, with every bar full, and that reopens unchanged', () => {
    const doc = withNotes(song([GUITAR, BASS], 3), [0]);
    const target = { at: 1 };
    const riff = riffFromAnswer(
      answer(
        part(1, 'guitar', [{ beats: [beat(4, [note(6, 0, ['palmMute']), note(5, 0, ['palmMute'])], { dotted: true }), ...Array.from({ length: 3 }, (_, i) => beat(8, [note(4, 2, i < 2 ? ['slide'] : [])], { triplet: true })), beat(2, [note(3, 4, ['bend', 'letRing'])])] }]),
        part(0, 'drums', [rockBar()], 'Drums'),
      ),
      doc,
      target,
    );
    const e = applyRiff(doc, START, target, riff);
    const tex = docToTex(e.doc);
    const score = parse(tex);
    expect(score.tracks).toHaveLength(3);
    expect(score.tracks[2].staves[0].isPercussion).toBe(true);
    for (let b = 0; b < 3; b++) for (let t = 0; t < 3; t++) expect(barStatus(e.doc, t, b).diff).toBe(0);
    expect(score.tracks[0].staves[0].bars[1].voices[0].beats[0].notes.map((n) => n.isPalmMute)).toEqual([true, true]);
    expect(docToTex(scoreToDoc(score).doc)).toBe(tex);
  });

  it('draws ASCII tab with wider columns for two-digit frets', () => {
    const doc = song();
    const riff = riffFromAnswer(answer(part(1, 'guitar', [{ beats: [beat(2, [note(6, 12)]), beat(2, [note(6, 3, ['dead'])])] }])), doc, { at: 0 });
    const tab = asciiTab([applyRiff(doc, START, { at: 0 }, riff).doc.bars[0]], 0, 6, ['e', 'B', 'G', 'D', 'A', 'D']).split('\n');
    expect(tab[5]).toBe('D |-12-x-|');
    expect(tab[0]).toBe('e |------|');
  });
});

describe('server: RiffAssistant', () => {
  const req: RiffRequest = { mode: 'generate', prompt: 'a riff', bars: 1, song: 'Song: "x"', focus: 'Bar 1' };
  const reply: AiRiff = answer(part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0, 0, 0])]));

  /** A client that answers each call with the next of `answers` (the last one repeats). */
  function fakeClient(...answers: (Partial<Anthropic.Beta.BetaMessage> | Error)[]) {
    const calls: unknown[] = [];
    const client = {
      beta: {
        messages: {
          // Like the SDK: stream() returns at once, finalMessage() resolves or throws.
          stream: (params: unknown) => {
            calls.push(params);
            const res = answers[Math.min(calls.length, answers.length) - 1];
            // Real answers always carry usage; the server logs it.
            const usage = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
            // The text comes as two deltas through on('text'), before finalMessage() resolves.
            const text = res instanceof Error ? '' : (res.content ?? []).flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
            const listeners: ((delta: string) => void)[] = [];
            const stream = {
              on: (event: string, cb: (delta: string) => void) => (event === 'text' && listeners.push(cb), stream),
              finalMessage: async () => {
                if (res instanceof Error) throw res;
                for (const part of text ? [text.slice(0, 7), text.slice(7)] : []) listeners.forEach((cb) => cb(part));
                return { usage, ...res };
              },
            };
            return stream;
          },
        },
      },
    } as unknown as Anthropic;
    return { client, calls };
  }

  it('calls Claude with the prompt, the schema and the fallback, and parses the JSON', async () => {
    const { client, calls } = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) } as Anthropic.Beta.BetaTextBlock] });
    expect(await askClaude(client, req)).toEqual({ riff: reply, corrected: false, tokens: { input: 100, cacheWrite: 0, cacheRead: 0, output: 50 } });
    expect(calls).toHaveLength(1);
    const params = calls[0] as Record<string, any>;
    expect(params.model).toBe(RIFF_MODEL);
    expect(params.fallbacks).toBe('default');
    expect(params.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(params.max_tokens).toBe(64000);
    expect(params.output_config.format).toEqual({ type: 'json_schema', schema: RIFF_SCHEMA });
    // Writing something new thinks harder than improving bars that are there.
    expect(params.output_config.effort).toBe('high');
    const improve = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) } as Anthropic.Beta.BetaTextBlock] });
    await askClaude(improve.client, { ...req, mode: 'improve' });
    expect((improve.calls[0] as Record<string, any>).output_config.effort).toBe('medium');
    expect(params.messages[0].content[0]).toEqual({ type: 'text', text: 'Song: "x"', cache_control: { type: 'ephemeral' } });
    expect(params.messages[0].content[1].text).toContain('Write something new of exactly 1 bar per part.');
    expect(params.system).toContain('write exactly one part: the track they are working on');
  });

  it('turns refusals, cut-off answers and broken JSON into readable errors', async () => {
    await expect(askClaude(fakeClient({ stop_reason: 'refusal', content: [] }).client, req)).rejects.toMatchObject({ status: 422 });
    await expect(askClaude(fakeClient({ stop_reason: 'max_tokens', content: [] }).client, req)).rejects.toThrow(/fewer bars/);
    await expect(askClaude(fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"parts": [' } as Anthropic.Beta.BetaTextBlock] }).client, req)).rejects.toThrow(/not a riff/);
    await expect(askClaude(fakeClient(new TypeError('fetch failed')).client, req)).rejects.toThrow(/Could not reach/);
  });

  const text = (riff: unknown) => ({ stop_reason: 'end_turn' as const, content: [{ type: 'text', text: JSON.stringify(riff) } as Anthropic.Beta.BetaTextBlock] });
  // A bar of six eighths where 4/4 needs eight.
  const short: AiRiff = answer(part(1, 'guitar', [eighths([0, 0, 0, 0, 0, 0])]));
  const checked: RiffRequest = { ...req, check: { key: null, barQuarters: [4], tracks: [{ kind: 'guitar', tuning: [64, 59, 55, 50, 45, 40] }] } };

  it('passes a question on without checking it: there are no parts to fix', async () => {
    const asked = { ...answer(), question: 'Early or late Metallica?' };
    const { client, calls } = fakeClient(text(asked));
    expect((await askClaude(client, checked)).riff).toEqual(asked);
    expect(calls).toHaveLength(1);
  });

  it('sends the problems the checks find back once, and keeps the corrected answer', async () => {
    const { client, calls } = fakeClient(text(short), text(reply));
    const got = await askClaude(client, checked);
    expect(got).toEqual({ riff: reply, corrected: true, tokens: { input: 200, cacheWrite: 0, cacheRead: 0, output: 100 } });
    const second = (calls[1] as { messages: { role: string; content: unknown }[] }).messages;
    expect(second.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(second[1].content).toBe(JSON.stringify(short));
    // The correction is asked at the same effort, so it reads the song from the same cache.
    expect((calls[1] as { output_config: { effort: string } }).output_config.effort).toBe('high');
    expect(second[2].content).toMatch(/Part 1, bar 1 adds up to 3 quarter notes; it needs exactly 4\./);
    // The song and the question are the same turn as before, so the second call reads them from the cache.
    expect(second[0]).toEqual((calls[0] as { messages: unknown[] }).messages[0]);
  });

  it('streams the answer as it is written, and starts over for the correction', async () => {
    const events: RiffEvent[] = [];
    await askClaude(fakeClient(text(short), text(reply)).client, checked, (e) => events.push(e));
    expect(events.map((e) => e.type)).toEqual(['text', 'text', 'restart', 'text', 'text']);
    expect(events[2]).toEqual({ type: 'restart', problems: 1 });
    const written = (from: number, to: number) => events.slice(from, to).map((e) => (e.type === 'text' ? e.text : '')).join('');
    expect(written(0, 2)).toBe(JSON.stringify(short));
    expect(written(3, 5)).toBe(JSON.stringify(reply));
  });

  it('keeps the first answer when the correction is worse or fails', async () => {
    const worse = answer(part(1, 'guitar', [eighths([0, 0, 0]), eighths([0])]));
    expect((await askClaude(fakeClient(text(short), text(worse)).client, checked)).riff).toEqual(short);
    const failed = await askClaude(fakeClient(text(short), new TypeError('fetch failed')).client, checked);
    expect(failed).toMatchObject({ riff: short, corrected: false });
  });

  const usage = { plan: 'Fretlane Cloud', used: 40, allowance: 96, resetsOn: '2026-11-01T00:00:00.000Z' };

  it('describes the month\'s assistant bars for the editor', () => {
    expect(describeUsage(usage)).toBe('40 of 96 assistant bars used this month (Fretlane Cloud); resets on 1 November.');
  });

  it('fills the bar under the assistant and warns as the month\'s bars run low', () => {
    expect(usageMeter(usage)).toEqual({ fraction: 40 / 96, label: '40 of 96 bars used · resets 1 Nov', level: 'ok' });
    expect(usageMeter({ ...usage, used: 80 }).level).toBe('low');
    expect(usageMeter({ ...usage, used: 96 })).toEqual({ fraction: 1, label: 'All 96 bars used · resets 1 Nov', level: 'out' });
    // Never past full, even if the website counted a little over.
    expect(usageMeter({ ...usage, used: 100 }).fraction).toBe(1);
  });

  it('asks Fretlane Cloud whether the assistant can be used, and needs no plan with an own key', async () => {
    const status = { access: 'ok', usage, pricingUrl: 'https://x/pricing' };
    let asked = 0;
    const cloud = { pricingUrl: 'https://x/pricing', assistantStatus: async () => (asked++, status) } as unknown as FretlaneCloud;
    expect(await new RiffAssistant(cloud, undefined).status()).toEqual(status);
    const { client } = fakeClient({ stop_reason: 'end_turn', content: [] });
    expect(await new RiffAssistant(cloud, undefined, client).status()).toEqual({ access: 'own-key', usage: null, pricingUrl: 'https://x/pricing' });
    expect(asked).toBe(1);
  });

  it('uses Fretlane Cloud without an own key, and asks to sign in when signed out', async () => {
    let sent: unknown = null;
    const cloud = {
      status: () => ({ connected: sent !== 'signed-out', email: 'a@b.c', siteUrl: 'https://x' }),
      riffAssistant: async (r: RiffRequest) => {
        sent = r;
        return { riff: reply, usage, notice: 'Left out Drums.' };
      },
    } as unknown as FretlaneCloud;
    const assistant = new RiffAssistant(cloud, undefined);
    expect(assistant.via).toBe('cloud');
    // The plan's monthly bars and the website's notice come through to the editor.
    expect(await assistant.riff(req)).toEqual({ riff: reply, via: 'cloud', usage, notice: 'Left out Drums.' });
    expect(sent).toEqual(req);
    await expect(assistant.riff({ ...req, bars: 99 })).rejects.toBeInstanceOf(HttpError);
    sent = 'signed-out';
    await expect(assistant.riff(req)).rejects.toMatchObject({ status: 402 });
  });

  it('uses the own key when one is set', async () => {
    const { client } = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) } as Anthropic.Beta.BetaTextBlock] });
    const assistant = new RiffAssistant({ status: () => ({ connected: false }) } as unknown as FretlaneCloud, undefined, client);
    expect(await assistant.riff(req)).toEqual({ riff: reply, via: 'own-key' });
  });
});

/**
 * da_resonator as a PHASE effect plugin (PHASE plugin API v1 with extensions 1.1 and 1.4): the instance
 * PHASE creates per audio context. The same core as the app (ParamStore, ModController, StateHub)
 * runs without an interface here and drives the same worklet; PHASE owns the state (a snapshot in
 * the format of the presets) and hands every change over with setState().
 */
import { ModController } from '../core/ModController';
import { ParamStore } from '../core/ParamStore';
import { StateHub } from '../core/state';
import type { EngineSnapshot } from '../core/types';
import { MIDI_CONTINUE, MIDI_START, MIDI_STOP, MIDI_TICK } from '../dsp/extClock';
import type { FromWorklet, ToWorklet } from '../shared/messages';
import { NUM_BANDS, PARAM_BY_ID, bandParamId, bandParamIdR } from '../shared/params';

/** what PHASE passes to create() */
export interface CreateOptions {
  wet: boolean;
  processor: string;
  state?: unknown;
  tempo?: number;
}

/** PHASE's clock statuses (MIDI clock bytes) as the events of dsp/extClock.ts */
const CLOCK_EVENTS: Record<number, number> = { 0xf8: MIDI_TICK, 0xfa: MIDI_START, 0xfb: MIDI_CONTINUE, 0xfc: MIDI_STOP };

/** a snapshot with every param of this version (defaults for the missing ones) */
export function defaultSnapshot(): EngineSnapshot {
  const params = new ParamStore();
  return new StateHub(params, new ModController(params, () => {})).get();
}

/** one analyser per channel behind `src` */
function channelTaps(ctx: BaseAudioContext, src: AudioNode): [AnalyserNode, AnalyserNode, AudioNode[]] {
  const up = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
  const l = new AnalyserNode(ctx, { fftSize: 4096, smoothingTimeConstant: 0.75 });
  const r = new AnalyserNode(ctx, { fftSize: 4096, smoothingTimeConstant: 0.75 });
  src.connect(up);
  up.connect(split);
  split.connect(l, 0);
  split.connect(r, 1);
  return [l, r, [up, split]];
}

export function create(context: BaseAudioContext, options: CreateOptions) {
  const params = new ParamStore();
  let node: AudioWorkletNode | null = null;
  const post = (m: ToWorklet) => node?.port.postMessage(m);
  const mod = new ModController(params, (config) => post({ type: 'modConfig', config }), () => post({ type: 'clockReset' }));
  const hub = new StateHub(params, mod);
  /** the tempo of PHASE runs the resonator's clock (its own BPM stays in the state) */
  let tempo = options.tempo ?? 120;
  const bpmIndex = PARAM_BY_ID['clock.bpm']?.index;
  const baseValues = () => {
    const values = params.baseValues();
    if (bpmIndex !== undefined) values[bpmIndex] = Math.min(300, Math.max(20, tempo));
    return values;
  };
  /** routes and triggers last applied: a change of these rebuilds the routing, values alone do not */
  let structure = '';
  const structureOf = (s: EngineSnapshot) => JSON.stringify([s.version, s.routes, s.triggers]);
  const apply = (state: unknown) => {
    if (!state || typeof state !== 'object') return;
    const s = state as EngineSnapshot;
    const next = structureOf(s);
    if (next !== structure || !s.params) {
      hub.set(s);
      structure = next;
      return;
    }
    // a fader move: only the changed values, the routing and the modulation run on
    for (const [id, v] of Object.entries(s.params)) if (PARAM_BY_ID[id] && Number.isFinite(v) && params.get(id) !== v) params.set(id, v);
  };
  try {
    apply(options.state);
  } catch (err) {
    console.warn('[da-resonator] state not applied:', err);
  }
  if (!structure) structure = structureOf(hub.get());

  const input = new GainNode(context, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  // the first messages at construction: an export renders the state from its first sample
  const init: ToWorklet[] = [
    { type: 'monitorReadout', on: false },
    { type: 'params', values: baseValues() },
    { type: 'modConfig', config: mod.routing.config() },
    { type: 'clockOn', int: true, midi: false },
  ];
  node = new AudioWorkletNode(context, options.processor, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { init, sleepOnSilence: true },
  });
  input.connect(node);

  // base values go to the worklet once per task, however many changed
  let queued = false;
  const flush = () => {
    queued = false;
    post({ type: 'params', values: baseValues() });
  };
  params.subscribeAll(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(flush);
  });

  /* ---------- read-only data for the interface ---------- */
  const listeners = new Set<(m: unknown) => void>();
  node.port.onmessage = (e: MessageEvent<FromWorklet>) => {
    for (const listener of listeners) listener(e.data);
  };
  let analysers: Record<string, AnalyserNode> | undefined;
  let tapNodes: AudioNode[] = [];
  const live = typeof AudioContext !== 'undefined' && context instanceof AudioContext;
  const monitor = {
    subscribe(listener: (m: unknown) => void) {
      const receive = (m: unknown) => listener(m);
      const first = listeners.size === 0;
      listeners.add(receive);
      if (first) post({ type: 'monitorReadout', on: true });
      return () => {
        if (listeners.delete(receive) && listeners.size === 0) post({ type: 'monitorReadout', on: false });
      };
    },
    analysers() {
      if (!analysers && node) {
        const inAll = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0.75 });
        const outAll = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0.75 });
        input.connect(inAll);
        node.connect(outAll);
        const [inL, inR, a] = channelTaps(context, input);
        const [outL, outR, b] = channelTaps(context, node);
        analysers = { in: inAll, out: outAll, inL, inR, outL, outR };
        tapNodes = [inAll, outAll, inL, inR, outL, outR, ...a, ...b];
      }
      return analysers;
    },
  };

  let alignTimer: ReturnType<typeof setTimeout> | undefined;
  /** PHASE's clock arrives (extension 1.4) and drives the internal clock */
  let hostClock = false;
  return {
    input,
    output: node,
    parameters: new Map<string, AudioParam>(),
    setTempo(bpm: number) {
      if (bpm === tempo) return;
      tempo = bpm;
      if (!queued) {
        queued = true;
        queueMicrotask(flush);
      }
    },
    setKey() {},
    /** transport start: the clock (and the LFOs and clock mods on it) start on beat 1 */
    align(at: number) {
      if (alignTimer !== undefined) clearTimeout(alignTimer);
      // PHASE's clock brings its Start sample-accurately itself
      if (hostClock) return;
      const wait = live ? Math.max(0, at - context.currentTime) * 1000 : 0;
      if (wait < 1) post({ type: 'clockReset' });
      else alignTimer = setTimeout(() => post({ type: 'clockReset' }), wait);
    },
    /**
     * Extension 1.4: PHASE's sequencer clock (live only). From the first event on it drives the
     * internal clock: tempo, Start, Stop and Continue with position as PHASE plays them.
     */
    clock(status: number, at: number, beats?: number) {
      const ev = CLOCK_EVENTS[status];
      if (ev === undefined || !live || !Number.isFinite(at)) return;
      if (!hostClock) {
        hostClock = true;
        if (alignTimer !== undefined) clearTimeout(alignTimer);
        alignTimer = undefined;
        post({ type: 'hostClock', on: true });
      }
      post(typeof beats === 'number' && Number.isFinite(beats) ? { type: 'midiClock', ev, t: at, beats } : { type: 'midiClock', ev, t: at });
    },
    setState(state: unknown) {
      apply(state);
    },
    command(name: string, data?: unknown) {
      const d = (data ?? {}) as { band?: number; on?: boolean; ch?: 0 | 1 | 2; depth?: number };
      if (name === 'panic') {
        // as the app's panic: the new values reach the worklet before the reset
        for (let b = 0; b < NUM_BANDS; b++) {
          params.set(bandParamId(b, 'fb'), 0);
          params.set(bandParamIdR(b, 'fb'), 0);
        }
        params.set('fbAllOn', 0);
        params.set('fbAllOnR', 0);
        flush();
        post({ type: 'reset' });
      }
      else if (name === 'clockReset') post({ type: 'clockReset' });
      else if (name === 'wobble' && typeof d.band === 'number') post({ type: 'wobble', band: d.band, on: d.on === true, ch: d.ch ?? 0, depth: d.depth });
    },
    monitor() {
      return live ? monitor : undefined;
    },
    dispose() {
      if (alignTimer !== undefined) clearTimeout(alignTimer);
      listeners.clear();
      if (node) {
        node.port.onmessage = null;
        node.port.postMessage({ type: 'dispose' });
        node.disconnect();
      }
      input.disconnect();
      for (const n of tapNodes) n.disconnect();
      node = null;
    },
  };
}

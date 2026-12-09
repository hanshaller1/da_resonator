/**
 * The app's interface inside PHASE: an EngineAPI on top of the PHASE plugin host. The interface
 * never talks to the audio node: it keeps its own copy of the state (same core classes as the app),
 * hands every change to PHASE (host.setState, one undo step per gesture) and takes changes from
 * elsewhere (undo, PHASE's panel, project load) from host.subscribeState. Meters, modulation
 * readouts and analysers arrive read-only through host.monitor(). Sources, audio inputs and MIDI
 * belong to PHASE here and are not offered.
 */
import { Emitter } from '../core/Emitter';
import { ModController } from '../core/ModController';
import { ParamStore } from '../core/ParamStore';
import { StateHub } from '../core/state';
import type { ChannelAnalysers, EngineAPI, EngineSnapshot, EngineState, InputAPI, MeterBusAPI, MidiAPI, SourceInfo, SourceKind, StateProvider, Unsubscribe } from '../core/types';
import type { MeterFrame, ModFrame } from '../shared/messages';
import { NUM_BANDS, bandParamId, bandParamIdR } from '../shared/params';

/** what PHASE hands the interface (see PHASE's src/plugin-api.ts, PhasePluginHost) */
export interface PhaseHost {
  getState(): unknown;
  setState(state: unknown): void;
  subscribeState(listener: (state: unknown) => void): () => void;
  beginEdit(): void;
  endEdit(): void;
  tempo(): number;
  subscribeTempo(listener: (bpm: number) => void): () => void;
  monitor(): PhaseMonitor | undefined;
  subscribeMonitor(listener: (monitor: PhaseMonitor | undefined) => void): () => void;
  command(name: string, data?: unknown): void;
}
interface PhaseMonitor {
  subscribe(listener: (message: unknown) => void): () => void;
  analysers?(): Record<string, AnalyserNode> | undefined;
}

const none = () => () => {};

const INPUT: InputAPI = {
  supported: false,
  allowed: false,
  namesHidden: false,
  devices: [],
  status: 'off',
  deviceId: '',
  label: '',
  deviceChannels: 0,
  channels: 'stereo',
  autoElektron: false,
  use: async () => {},
  rescan: async () => {},
  report: async () => ['The resonator runs inside PHASE: PHASE feeds it with the mix.'],
  setChannels() {},
  setAutoElektron() {},
  onChange: none,
  onNotice: none,
};

const MIDI: MidiAPI = {
  status: 'unsupported',
  wasEnabled: false,
  devices: [],
  deviceId: '',
  deviceName: '',
  connected: false,
  clockDeviceId: '',
  clockDeviceName: '',
  clockFrom: '',
  clockConnected: false,
  clockBpm: 0,
  clockBeats: 0,
  clockRunning: false,
  autoElektron: false,
  channels: { in: 0, l: 0, r: 0 },
  intClockOn: true,
  midiClockOn: false,
  offsetMs: 0,
  learning: null,
  clockAt: -Infinity,
  ccAt: -Infinity,
  pcAt: -Infinity,
  lastCc: null,
  enable: async () => {},
  disable() {},
  choose() {},
  chooseClock() {},
  setAutoElektron() {},
  setChannel() {},
  setClockOn() {},
  setOffset() {},
  ccOf: () => undefined,
  paramOf: () => undefined,
  mapEntries: () => [],
  setCc() {},
  learn() {},
  resetMap() {},
  exportMap: () => ({ fileName: 'midi-map.json', text: '{}' }),
  importMap: () => ({ ok: false, reason: 'MIDI belongs to PHASE here.' }),
  onChange: none,
  onNotice: none,
  onProgram: none,
  onNote: none,
  lastNote: null,
  onLearn: none,
  triggerLearning: null,
  triggerOf: () => undefined,
  setTrigger() {},
  learnTrigger() {},
  onTrigger: none,
  onTriggerLearn: none,
};

const SOURCES: SourceInfo[] = [];

export function createHostEngine(host: PhaseHost): EngineAPI & { embedded: string } {
  const params = new ParamStore();
  const mod = new ModController(params, () => {}, () => host.command('clockReset'));
  const hub = new StateHub(params, mod);
  const meterE = new Emitter<[MeterFrame]>();
  let lastMeter: MeterFrame | null = null;
  const stateE = new Emitter<[EngineState]>();

  /* ---------- state: PHASE owns it ---------- */
  /** applying a state from PHASE: the resulting changes are not sent back */
  let applying = false;
  const load = (state: unknown) => {
    if (!state || typeof state !== 'object') return;
    applying = true;
    try {
      hub.set(state);
    } catch (err) {
      console.warn('[da-resonator] state not applied:', err);
    } finally {
      applying = false;
    }
    modules = JSON.stringify(hub.get().modules);
  };
  let modules = '';
  load(host.getState());
  let queued = false;
  const send = () => {
    queued = false;
    const snapshot = hub.get();
    modules = JSON.stringify(snapshot.modules);
    host.setState(snapshot);
  };
  const changed = () => {
    if (applying || queued) return;
    queued = true;
    queueMicrotask(send);
  };
  params.subscribeAll(changed);
  mod.onChange(changed);
  // module state (macro names …) has no change event: looked at once a second
  setInterval(() => {
    if (!applying && JSON.stringify(hub.get().modules) !== modules) changed();
  }, 1000);
  host.subscribeState(load);
  // one gesture is one undo step in PHASE
  params.onGesture((_id, phase) => (phase === 'begin' ? host.beginEdit() : host.endEdit()));

  /* ---------- read-only data from the instance ---------- */
  let analysers: Record<string, AnalyserNode> | undefined;
  let stopMonitor: (() => void) | undefined;
  let state: EngineState = 'idle';
  const attach = (monitor: PhaseMonitor | undefined) => {
    stopMonitor?.();
    stopMonitor = undefined;
    analysers = monitor?.analysers?.();
    if (monitor)
      stopMonitor = monitor.subscribe((data) => {
        const m = data as { type?: string };
        if (m.type === 'meters') {
          lastMeter = m as unknown as MeterFrame;
          meterE.emit(lastMeter);
        } else if (m.type === 'mod') mod.applyFrame(m as unknown as ModFrame);
      });
    state = monitor ? 'running' : 'idle';
    stateE.emit(state);
  };
  attach(host.monitor());
  host.subscribeMonitor(attach);

  const meters: MeterBusAPI = { subscribe: (cb) => meterE.on(cb), latest: () => lastMeter };
  const engine: EngineAPI & { embedded: string } = {
    embedded: 'PHASE',
    params,
    meters,
    sources: SOURCES,
    /** PHASE starts the audio (Audio starten in PHASE) */
    start: async () => {},
    get state() {
      return state;
    },
    onStateChange: (cb) => stateE.on(cb),
    get sampleRate() {
      return analysers?.out?.context.sampleRate ?? 48000;
    },
    source: 'pulses' as SourceKind,
    onSourceChange: none as (cb: (k: SourceKind, label: string) => void) => Unsubscribe,
    setSource: async () => {},
    loadFile: async () => {},
    setPlaying() {},
    playing: true,
    onPlayingChange: none as (cb: (on: boolean) => void) => Unsubscribe,
    setSourceLevel() {},
    input: INPUT,
    midi: MIDI,
    panic() {
      // as the app's panic: every band's feedback to 0 and Feedback All off, in both channels (the
      // instance does the same at once and clears the ringing; the state follows through PHASE)
      for (let b = 0; b < NUM_BANDS; b++) {
        params.set(bandParamId(b, 'fb'), 0);
        params.set(bandParamIdR(b, 'fb'), 0);
      }
      params.set('fbAllOn', 0);
      params.set('fbAllOnR', 0);
      host.command('panic');
    },
    wobble(band, on, ch = 0, depth) {
      host.command('wobble', { band, on, ch, depth });
    },
    get analyserOut() {
      return analysers?.out ?? null;
    },
    get analyserIn() {
      return analysers?.in ?? null;
    },
    get analysersLR(): ChannelAnalysers | null {
      return analysers ? { inL: analysers.inL, inR: analysers.inR, outL: analysers.outL, outR: analysers.outR } : null;
    },
    mod,
    getState: (): EngineSnapshot => hub.get(),
    setState: (s) => hub.set(s),
    registerStateProvider: (key: string, p: StateProvider) => hub.register(key, p),
  };
  return engine;
}

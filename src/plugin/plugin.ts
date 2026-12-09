/**
 * da_resonator as a PHASE effect plugin (PHASE plugin API v1, extension 1.1). scripts/build-plugin.mjs
 * bundles this file with the worklet code and the interface into phasefx/da-resonator.phasefx.js.
 * PHASE plays it in the fixed resonator slot of its master (after the sum with the sends, before the
 * limiter) and shows the app's interface in a window.
 */
import worklet from 'phasefx:worklet';
import html from 'phasefx:ui';
import { PARAM_BY_ID, type ParamSpec } from '../shared/params';
import { create, defaultSnapshot } from './instance';

declare const PLUGIN_VERSION: string;

/** the knobs PHASE shows in the slot; the full interface is in the window */
const CONTROLS = ['resOffset', 'spread', 'analog', 'inputGain', 'mix', 'outputGain'];

const unit = (p: ParamSpec) => (p.unit === 'dB' ? 'db' : p.unit === 'Hz' ? 'hz' : p.unit === '%' && p.min === 0 && p.max === 1 ? 'percent' : undefined);
const parameters = CONTROLS.map((id) => {
  const p = PARAM_BY_ID[id];
  return { key: id, label: p.label, min: p.min, max: p.max, default: p.def, unit: unit(p), log: p.curve === 'exp' };
});

type Snapshot = { params?: Record<string, number> };
const snapshotOf = (state: unknown): Snapshot => (state && typeof state === 'object' ? (state as Snapshot) : defaultSnapshot());

export default {
  manifest: {
    id: 'da-resonator',
    name: 'da_resonator',
    version: PLUGIN_VERSION,
    apiVersion: 1,
    description: 'Resonante Filterbank: 10 Bänder mit Level, Resonanz und Feedback, Feedback All, Filter, Banddynamik und eigener Modulation.',
    channels: { inputs: 2, outputs: 2 },
    latency: 0,
    // band and global feedback can keep ringing on their own
    tail: 20,
    uses: ['master'],
    parameters: [],
  },
  worklet,
  create,
  ui: { html, width: 1200, height: 700 },
  /** the slot's knobs read and write the stored snapshot (the resonator has no AudioParams) */
  stateControls: {
    parameters,
    read(state: unknown) {
      const params = snapshotOf(state).params ?? {};
      return Object.fromEntries(CONTROLS.map((id) => [id, typeof params[id] === 'number' ? params[id] : PARAM_BY_ID[id].def]));
    },
    write(state: unknown, key: string, value: number) {
      const snapshot = snapshotOf(state);
      const p = PARAM_BY_ID[key];
      if (!p) return snapshot;
      return { ...snapshot, params: { ...snapshot.params, [key]: Math.min(p.max, Math.max(p.min, value)) } };
    },
  },
};

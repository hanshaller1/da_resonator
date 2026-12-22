/**
 * CONFIG → LOOP page: DRIVE and CEILING of the feedback loops and where they take the bands (before or after
 * the fader), for the bands (route BAND or COMMON) and for Feedback All. All params are saved with the preset;
 * DRIVE OFF and the default taps are the sound before this page existed. DSP: dsp/driveLoop.ts.
 */
import type { ParamStoreAPI } from '../../core/types';
import { LOOP_CEIL_STEPS, LOOP_DRIVE_STEPS } from '../../shared/paramdefs/modules';
import { paramButtons } from '../components/paramButtons';
import { h } from '../dom';

export const driveOf = (p: ParamStoreAPI, id: string) => LOOP_DRIVE_STEPS[Math.round(p.get(id))] ?? 0;
const ceilOf = (p: ParamStoreAPI, id: string) => LOOP_CEIL_STEPS[Math.round(p.get(id))] ?? 1;
const isCommon = (p: ParamStoreAPI) => p.get('reso.route') >= 0.5;
const tapText = (p: ParamStoreAPI, id: string) => (p.get(id) >= 0.5 ? 'after the fader' : 'before the fader');

/** status line of the page: "FB COMMON: drive 4, ceiling 1, after the fader · FB ALL: drive off, …" */
export function loopText(p: ParamStoreAPI): string {
  const loop = (drive: string, ceil: string) => (driveOf(p, drive) ? `drive ${driveOf(p, drive)}, ceiling ${ceilOf(p, ceil)}` : 'drive off');
  const common = isCommon(p);
  return [
    `FB ${common ? 'COMMON' : 'BAND'}: ${loop('reso.drive', 'reso.ceil')}, ${tapText(p, common ? 'reso.tapCommon' : 'reso.tapBand')}`,
    `FB ALL: ${loop('reso.allDrive', 'reso.allCeil')}, ${tapText(p, 'reso.tapAll')}`,
  ].join(' · ');
}

const DRIVE_ITEMS: [string, string][] = LOOP_DRIVE_STEPS.map((v) => (v ? [String(v), `The loop saturates, ${v} × into the curve: more harmonics, lower pitch, longer ring`] : ['OFF', 'The level limiter: clean tone, no drive']));
const CEIL_ITEMS: [string, string][] = LOOP_CEIL_STEPS.map((v) => [String(v), `The loop feeds back at most ${v} × full scale. Low: an input drives it early. High: later and louder`]);

export function buildLoopPage(p: ParamStoreAPI): HTMLElement {
  const row = (key: string, ...el: HTMLElement[]) => h('div', { class: 'cfg-row' }, h('span', { class: 'cfg-key' }, key), ...el);
  const card = (title: string, ...children: HTMLElement[]) => h('section', { class: 'cfg-card' }, h('div', { class: 'cfg-card-head' }, h('h3', { class: 'cfg-title micro-label' }, title)), ...children);
  const tap = (id: string, who: string, pre: string, post: string) => paramButtons(p, id, [
    ['PRE', `${who} before the fader: ${pre}`],
    ['POST', `${who} after the fader and the band dynamics: ${post}`],
  ], `Tap: ${who}`);

  // the tap belongs to the route: only the one in use is shown
  const tapBand = tap('reso.tapBand', 'Each band', 'it rings on with its fader down', 'a raised fader feeds back more, a lowered one less');
  const tapCommon = tap('reso.tapCommon', 'The bands', 'the faders only mix, the loop stays', 'a raised fader lets its band ring (hardware)');
  const syncTap = () => {
    tapBand.hidden = isCommon(p);
    tapCommon.hidden = !isCommon(p);
  };
  syncTap();
  p.subscribe('reso.route', syncTap);

  const bands = card(
    'Bands · FB',
    row('FB', paramButtons(p, 'reso.route', [
      ['BAND', 'Each band feeds back into itself'],
      ['COMMON', 'The bands feed back into the shared input of all bands (hardware)'],
    ], 'Feedback route')),
    row('TAP', tapBand, tapCommon),
    row('DRIVE', paramButtons(p, 'reso.drive', DRIVE_ITEMS, 'Drive of the band loops')),
    row('CEIL', paramButtons(p, 'reso.ceil', CEIL_ITEMS, 'Ceiling of the band loops')),
    row('EVEN', paramButtons(p, 'reso.even', [
      ['OFF', 'DRIVE saturates evenly: odd harmonics only'],
      ['ON', 'DRIVE saturates slightly off centre: even harmonics too, for the bands and FB ALL'],
    ], 'Even harmonics of the drive')),
    h('p', { class: 'cfg-note' }, 'CEIL and EVEN work with DRIVE on.'),
  );
  const all = card(
    'FB All',
    row('TAP', tap('reso.tapAll', 'FB ALL takes the bands', 'the faders only mix, the loop stays', 'the faders shape the loop')),
    row('DRIVE', paramButtons(p, 'reso.allDrive', DRIVE_ITEMS, 'Drive of Feedback All')),
    row('CEIL', paramButtons(p, 'reso.allCeil', CEIL_ITEMS, 'Ceiling of Feedback All')),
    h('p', { class: 'cfg-note' }, 'FB ALL is switched on in the right column, with AMT and TONE. With DRIVE, TONE at 20 kHz leaves its loop unfiltered.'),
  );
  const help = card(
    'How it works',
    h('p', { class: 'cfg-note' }, 'DRIVE OFF: a limiter holds the loop level, the tone stays clean.'),
    h('p', { class: 'cfg-note' }, 'DRIVE 0.5–16: the loop itself saturates, like an analog circuit. The higher, the less FB a band needs to ring, and the lower its pitch. Bands on COMMON lock together.'),
    h('p', { class: 'cfg-note' }, 'CEIL: 0.25 sounds like a four times louder input at a quarter of the level, 4 the other way round. Turn OUTPUT down at 4.'),
    h('p', { class: 'cfg-note' }, 'Saved with the preset. Not for modulation.'),
  );
  // same three columns as the CLOCK page
  return h('div', { class: 'cfg-clk', hidden: true }, bands, all, help);
}

import type { ParamStoreAPI } from '../../core/types';
import { h, toggleClass } from '../dom';

/** segmented buttons for a discrete param (one button per option, [label, title]) */
export function paramButtons(p: ParamStoreAPI, id: string, items: [string, string][], ariaLabel: string): HTMLElement {
  const btns = items.map(([label, title], i) => {
    const b = h('button', { type: 'button', class: 'inst-btn', title }, label);
    b.addEventListener('click', () => p.set(id, i));
    return b;
  });
  const sync = () => {
    const v = Math.round(p.get(id));
    btns.forEach((b, i) => {
      toggleClass(b, 'is-selected', v === i);
      b.setAttribute('aria-pressed', String(v === i));
    });
  };
  sync();
  p.subscribe(id, sync);
  return h('span', { class: 'inst', role: 'group', 'aria-label': ariaLabel }, ...btns);
}

type PromptRow = HTMLElement & {id: 'label' | 'current' | 'next'};
import { emit, invoke, listen } from './util.js';
import { startScreen } from './screen-runtime.js';

const screen = startScreen('prompt', data => emit('screen:stats',data).catch(() => {}));
const main = document.querySelector('main')!;
let seq = 0;
function fit() {
  if (main.hidden) return;
  for (const row of main.children as HTMLCollectionOf<PromptRow>) {
    let size = main.clientHeight * ({label:.065,current:.18,next:.1}[row.id]);
    row.style.fontSize = size + 'px';
    while (row.scrollHeight > row.clientHeight && size > 10) {
      size *= .88;
      row.style.fontSize = size + 'px';
    }
  }
}
new ResizeObserver(fit).observe(main);
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') invoke('set_prompt_window',{monitorIndex:null});
});
await listen('prompt:set', ({payload:p}) => {
  if (p.seq <= seq) return;
  seq = p.seq;
  main.hidden = p.black;
  screen.configure(p.resolution);
  for (const row of main.children as HTMLCollectionOf<PromptRow>) row.textContent = p[row.id] || '';
  fit();
  screen.mark(p.sent);
});
await listen('prompt:probe', () => emit('prompt:ready',{}));
await emit('prompt:ready',{});

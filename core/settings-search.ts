export function initSettingsSearch(pop:HTMLElement) {
  const input=document.createElement('input');
  input.id='settings-query';
  input.type='search';
  input.placeholder='搜索设置';
  input.setAttribute('aria-label','搜索设置');
  const results=document.createElement('div');
  results.id='settings-matches';
  pop.querySelector('.settings-dialog-title')!.after(input);
  pop.querySelector('#settings-tabs')!.after(results);
  const clear=()=>{ input.value='';results.replaceChildren(); };
  input.oninput=()=>{
    const query=input.value.trim().toLowerCase();
    results.replaceChildren();
    if (!query) return;
    const seen=new Set<string>();
    for (const el of pop.querySelectorAll<HTMLElement>('.pop-pane :is(.pop-title,label,button,.pop-row)')) {
      const pane=el.closest<HTMLElement>('[data-pop-pane]');
      if(!pane||el.closest('[hidden]')||el.matches('.pop-row:has(label,button)'))continue;
      const text=(el.textContent||'').trim().replace(/\s+/g,' ');
      if(!text || !text.toLowerCase().includes(query) || seen.has(text))continue;
      seen.add(text);
      const tab=pop.querySelector<HTMLElement>('[data-pop-tab="'+pane.dataset.popPane+'"]');
      const button=document.createElement('button');
      button.type='button';
      const tabName=(tab?.textContent||'').trim();
      button.textContent=(tabName?tabName+'  /  ':'')+text.slice(0,65);
      button.onclick=()=>{
        clear();
        tab?.click();
        el.closest('details')?.setAttribute('open','');
        el.scrollIntoView({block:'center'});
        el.classList.add('settings-hit');
        setTimeout(()=>el.classList.remove('settings-hit'),1800);
      };
      results.append(button);
      if (seen.size===10)break;
    }
    if (!seen.size)results.textContent='未找到设置';
  };
  input.onkeydown=e=>{
    if(e.key==='Enter'){ e.preventDefault();results.querySelector('button')?.click(); }
    if(e.key==='Escape' && input.value){e.preventDefault();e.stopPropagation();clear();}
  };
  pop.querySelector('#settings-tabs')?.addEventListener('click',clear,true);
  new MutationObserver(()=>{if(pop.classList.contains('hidden'))clear();}).observe(pop,{attributes:true,attributeFilter:['class']});
}

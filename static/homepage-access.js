(() => {
  'use strict';
  const defaults = {title:'인증키 확인', description:'', placeholder:'인증키를 입력해 주세요.',
    confirm:'확인', cancel:'취소', denied:'인증불가'};

  // Build the exact same dialog for the live site and the editor iframe.
  function create(doc, copy) {
    const labels = {...defaults, ...copy};
    const box = doc.createElement('dialog');
    box.className = 'cn-key-dialog';
    box.setAttribute('aria-labelledby','cn-key-title');
    box.innerHTML = `
      <style>
      dialog.cn-key-dialog{box-sizing:border-box;position:fixed;inset:0;margin:auto;width:min(430px,92vw);max-height:90dvh;padding:26px;border:0;border-radius:22px;background:white;box-shadow:0 20px 70px #15244730;color:#162138;font:16px/1.5 system-ui,sans-serif;text-align:left;overflow:auto;overflow-wrap:anywhere}
      dialog.cn-key-dialog::backdrop{background:#19264173;backdrop-filter:blur(7px)}
      .cn-key-dialog form{display:grid;gap:14px;margin:0}
      .cn-key-dialog h2{font-size:22px;font-weight:750;margin:0;letter-spacing:-.04em}
      .cn-key-dialog p{font-size:14px;color:#495771;white-space:pre-line;margin:0}
      .cn-key-dialog p[role=alert]{color:#b32438}
      .cn-key-dialog input{box-sizing:border-box;width:100%;border:1px solid #c7d2e2;border-radius:12px;padding:13px 14px;background:#fff;font-size:16px;color:#15223c}
      .cn-key-dialog input:focus{outline:3px solid #d9e6ff;border-color:#316bea}
      .cn-key-dialog div{display:flex;gap:9px}
      .cn-key-dialog button{flex:1;padding:11px;border:0;background:#eef2f8;color:#344158;border-radius:11px;font:inherit;font-weight:650;cursor:pointer;overflow-wrap:anywhere}
      .cn-key-dialog button[type=submit]{background:#265ae8;color:#fff}
      .cn-key-dialog button:disabled{opacity:.6}
      </style>
      <form autocomplete="off">
        <h2 id="cn-key-title" data-prompt-field="title"></h2>
        <p data-prompt-field="description"></p>
        <input type="password" maxlength="256" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="인증키">
        <p role="alert" data-prompt-field="denied" hidden></p>
        <div><button type="button" data-prompt-field="cancel"></button><button type="submit" data-prompt-field="confirm"></button></div>
      </form>`;
    for (const el of box.querySelectorAll('[data-prompt-field]')) el.textContent=labels[el.dataset.promptField];
    box.querySelector('[data-prompt-field=description]').hidden=!labels.description;
    box.querySelector('input').placeholder=labels.placeholder;
    doc.body.append(box);
    return box;
  }
  window.CodeNoteAccess = {create, defaults};
  if (document.currentScript?.hasAttribute('data-editor') || document.getElementById('site')?.hasAttribute('sandbox')) return;

  const pending = 'cn-access:' + location.pathname + location.search;
  function open(trigger) {
    if (document.querySelector('.cn-key-dialog')) return;
    const ident = trigger.dataset.cnId;
    const labels = JSON.parse(trigger.dataset.cnPrompt);
    const box = create(document, labels);
    const field = box.querySelector('input'), error = box.querySelector('[role=alert]');
    const confirm = box.querySelector('[type=submit]');
    box.addEventListener('close',()=>{field.value='';box.remove();});
    box.querySelector('[data-prompt-field=cancel]').onclick=()=>box.close();
    box.querySelector('form').onsubmit=async event=>{
      event.preventDefault();
      if (confirm.disabled) return;
      error.hidden=true;
      confirm.disabled=true;
      try {
        const response=await fetch('/api/homepage/access/'+encodeURIComponent(ident),{
          method:'POST', cache:'no-store', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({code:field.value.trim()})
        });
        if (!box.open) return;
        if (response.ok && (await response.json()).status==='ok') {
          if (!trigger.hasAttribute('data-cn-open')) {
            try { sessionStorage.setItem(pending,ident); } catch (_) { /* repeat the click after reload */ }
          }
          location.reload();
          return;
        }
        error.textContent=response.status===401?labels.denied:'인증을 확인할 수 없습니다. 다시 시도해 주세요.';
      } catch (_) {
        error.textContent='연결을 확인한 후 다시 시도해 주세요.';
      } finally {
        field.value='';
        confirm.disabled=false;
        error.hidden=false;
        field.focus();
      }
    };
    box.showModal();
    field.focus();
  }
  function intercept(event) {
    if (event.type==='keydown' && !['Enter',' '].includes(event.key)) return;
    const trigger=event.target.closest?.('[data-cn-prompt]');
    if (!trigger) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open(trigger);
  }
  document.addEventListener('click',intercept,true);
  document.addEventListener('keydown',intercept,true);
  document.addEventListener('keydown',event=>{
    if (event.key==='Escape' && event.target.closest?.('.cn-key-dialog')) event.stopImmediatePropagation();
  },true);
  const direct=document.querySelector('[data-cn-open]');
  if (direct) open(direct);
  else {
    let key;
    try {key=sessionStorage.getItem(pending);sessionStorage.removeItem(pending);} catch (_) {}
    if (!key) return;
    const source=[...document.querySelectorAll('[data-cn-id]')].find(el=>el.dataset.cnId===key && !el.hasAttribute('data-cn-prompt'));
    if (source) {
      if (source.matches('a[href]') && !source.hasAttribute('data-modal-target') && !source.hasAttribute('data-recruit-modal-target')) source.removeAttribute('target');
      source.click();
    }
  }
})();

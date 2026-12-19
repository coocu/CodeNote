(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const frame = $('site'), selector = $('screen'), editor = $('editor');
  const manager = $('manager'), items = $('items');
  const loading = $('loading'), retry = $('retry');
  let styles = {}, switching = false;
  const routes = JSON.parse($('routes').textContent);
  const names = new Map(Array.from(selector.options, o => [o.value, o.textContent]));
  const panels = '[data-modal-panel],[data-recruit-modal-panel]';
  const siteHosts = new Set([location.hostname,new URL(routes.siteUrl || location.origin).hostname]);
  const isSiteLink = url => ['https:','http:'].includes(url.protocol) && siteHosts.has(url.hostname);
  const controls = 'button,a,summary,[data-modal-target],[data-recruit-modal-target],[role=button]';
  const afterLogin = {
    'staff-auth-form':'staff-home','phone-auth-form':'phone-home','partner-auth-form':'partner-home','catalog-auth-form':'catalog-home',
    'recruit-admin-auth-form':'contact-admin-control','staff-forensics-auth-form':'staff-forensics-resources'
  };
  const files = new Map(), history = [], trail = [];
  const blank = () => ({gates:{}, logins:{}, values:{}, order:{}, added:{}, deleted:[], types:{}, align:{}, offsets:{}, arrangements:[], widths:{}, moves:[], aliases:[]});
  let revision, pages={}, notice, previousNotice, base, current, doc, originals, root;
  let busy = false, active, timer, dragging;
  const uid = () => crypto.randomUUID().replace(/-/g,'').slice(0,16);
  const page = () => current?.split('/')[0];
  const embedded = new Set();
  const owner = key => embedded.has(key?.split('.')[0]) ? 'staff_forensics_links' : page();
  const patch = key => pages[owner(key)] ??= blank();
  const snapshot = () => JSON.stringify({pages, notice});
  const changed = () => base !== undefined && (snapshot() !== base || !!active?.dirty);
  const scope = sel => [...root.querySelectorAll(sel)].filter(node => root !== doc.body || !node.closest(panels));
  const stage = () => root.matches('[data-kind=section]') ? root : scope('[data-kind=section]')[0];
  const slug = key => pages[key]?.slug || routes.builtins[key];
  const getScroll = () => ({y:doc?.documentElement.scrollTop || 0, popup:root?.parentElement?.scrollTop || 0});
  const currentValue = key => key === 'notice' ? notice : pages[owner(key)]?.values[key] ?? originals[key];
  function element(type, text, css) {
    const el = document.createElement(type);
    if (css) el.className = css;
    if (text != null) el.textContent = text;
    return el;
  }
  function button(text, title, action, css) {
    const b = element('button', text, css);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', action);
    return b;
  }
  function message(text, error=false) {
    const el = $('message');
    el.textContent = text;
    el.classList.toggle('error', error);
    el.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => el.hidden = true, error ? 8000 : 2800);
  }
  function status() {
    const dirty = changed();
    $('state').textContent = busy ? (switching ? '화면 여는 중…' : '처리 중…') :
      !current ? '다시 시도' : dirty ? '저장 전' : '편집 중';
    frame.parentElement.setAttribute('aria-busy',String(busy));
    $('state').classList.toggle('dirty', dirty);
    $('save').disabled = busy || !dirty;
    $('undo').disabled = busy || (!history.length && !active?.dirty);
    $('back').disabled = busy || (!trail.length && !gateView);
    $('arrange').disabled = $('home').disabled = $('add').disabled = $('manage').disabled = busy || !current;
    document.body.classList.toggle('busy', busy);
  }
  function checkpoint() {
    history.push({current, state:snapshot(), scroll:getScroll()});
    if (history.length > 40) history.shift();
  }
  async function request(path, options={}) {
    const controller=new AbortController();
    const timeout=path ? setTimeout(()=>controller.abort(),15000) : null;
    try {
      return await readResponse(path,{...options,signal:controller.signal});
    } catch (err) {
      if (controller.signal.aborted) throw Error('화면 요청이 지연되고 있습니다. 다시 시도해 주세요.');
      throw err;
    } finally {clearTimeout(timeout);}
  }
  async function readResponse(path,options) {
    const res = await fetch('/api/homepage' + path, {cache:'no-store', ...options});
    if (res.status === 401 || res.status === 403)
      throw Error('인증이 만료됐습니다. 새 탭에서 관리자 인증 후 이 창에서 다시 시도해 주세요.');
    const data = await res.json().catch(() => null);
    if (!res.ok || !data)
      throw Error(typeof data?.detail === 'string' ? data.detail : '처리하지 못했습니다. 입력 내용을 확인해 주세요.');
    return data;
  }
  async function task(fn) {
    if (busy) return;
    busy = true;
    status();
    try { await fn(); }
    catch (err) { message(err.message, true); }
    finally {
      busy = switching = false;
      document.body.classList.remove('switching');
      status();
    }
  }
  const css = [
    '.cn-input-edit{display:block!important;width:auto!important;padding:4px 7px!important;margin:4px 0 0 auto!important;border:none!important;background:transparent!important;font-size:12px!important;color:#265ae8!important;cursor:pointer}',
    'input[data-test-key]{cursor:text!important;user-select:text!important}',
    '[data-removed]{display:none!important}',
    '.cn-picking [data-pos]:hover{outline:2px dashed #e42879!important;outline-offset:2px;cursor:crosshair!important}',
    '.cn-picked{outline:2px solid #245ee8!important;outline-offset:2px;background-color:#2563eb0f!important}',
    '[data-cne]:not(a,button,[aria-hidden=true]):hover,#site-notice-content:hover{outline:1px dashed #527fee;outline-offset:3px;cursor:text}',
    '[data-control]:hover{cursor:pointer!important}',
    '[data-control] [data-cne]:not(img):hover{cursor:text!important;outline:1px dashed #527fee;outline-offset:3px}',
    '[data-control] .cn-part{outline:2px solid #2563eb!important;outline-offset:3px;background-color:#eaf1ff!important}',
    '.home-action-card:hover{transform:none!important}',
    'html{scroll-behavior:auto!important}',
    '[data-pos][draggable=true]{-webkit-user-drag:element}',
    '.cn-selected{outline:2px solid #2563eb!important;outline-offset:3px}',
    'cn-edit{display:inline!important;white-space:pre-wrap;overflow-wrap:anywhere;background:#eff5ff;color:#182841;outline:2px solid #2563eb;outline-offset:3px;border-radius:3px;cursor:text;user-select:text!important;-webkit-user-select:text!important}',
    'cn-edit:empty:before{content:"\u200b"}',
    '.cn-before,.cn-after{outline:2px dashed #8dafff!important;background-color:#eff5ff!important}',
    '.cn-before{box-shadow:0 -4px #2563eb!important}.cn-after{box-shadow:0 4px #2563eb!important}',
    '#site-notice-content:empty:before{content:"공지 내용 입력";color:#75839c}',
    '#staff-forensics-links{cursor:pointer}',
    '.cn-links{display:grid;gap:12px;padding:24px;max-width:960px;margin:auto}',
    '.cn-links .staff-resource-card{display:flex;justify-content:space-between;padding:18px;color:#243452;text-decoration:none;border:1px solid #dfe6f0;border-radius:14px;font:15px sans-serif}'
  ].join('\n');

  function updateScreens() {
    for (const option of Array.from(selector.options)) {
      if (option.value.startsWith('custom_')) {names.delete(option.value);option.remove();}
    }
    for (const [key, data] of Object.entries(pages)) {
      if (!key.startsWith('custom_')) continue;
      names.set(key,data.name);
      selector.add(new Option(data.name,key));
    }
    selector.value = current || 'index';
  }

  const previewCache=new Map();
  function preview(key) {
    // No passwords, file bytes or live form values in the cache.
    const body=JSON.stringify(pages[key] || {});
    const cached=previewCache.get(key);
    if (cached?.body===body) return cached.pending;
    const pending=request('/preview/'+key,{method:'POST',headers:{'Content-Type':'application/json'},body});
    previewCache.delete(key);
    if (previewCache.size>=14) previewCache.delete(previewCache.keys().next().value);
    previewCache.set(key,{body,pending});
    pending.catch(()=>{if (previewCache.get(key)?.pending===pending) previewCache.delete(key);});
    return pending;
  }
  const promptNames={title:'제목',description:'안내 문구',placeholder:'입력 안내',confirm:'확인 버튼',cancel:'취소 버튼',denied:'인증 실패 문구'};
  let gateView;
  function closeGate() {
    if (!gateView) return;
    const {box}=gateView;
    gateView=null;
    box.querySelector('input').value='';
    box.remove();
    status();
  }
  function loginArea(control) {
    if (page()!=='index' || !control) return;
    if (control.matches('button[type=submit]') && control.form?.querySelector('[data-test-key]'))
      return control.form.id.replace(/-auth-form$/,'');
    if (control.closest('form') || control.matches('.back-mini')) return;
    const id=destination(control);
    return id?.startsWith('index/') ? routes.loginPanels[id.slice(6)] : undefined;
  }
  function conditionFields(container,rule,optional) {
    const words=fieldInput(container,optional?'포함할 단어 · 선택':'포함할 단어',rule?.words?.join(', '),'쉼표로 구분');
    words.name='words';
    words.spellcheck=false;
    const mode=element('select');
    mode.add(new Option('모든 단어 포함','all'));
    mode.add(new Option('한 단어 이상 포함','any'));
    mode.setAttribute('aria-label','인증키 단어 조건');
    mode.value=rule?.mode || 'all';
    container.append(mode);
    return {words,mode,read:()=>{
      const list=[...new Set(words.value.split(/[,，]/).map(w=>w.trim()).filter(Boolean))];
      if (!optional && !list.length) return '인증키에 포함할 단어를 입력해 주세요.';
      if (list.length>20 || list.some(word=>word.length>64)) return '단어는 64자 이내로 20개까지 입력해 주세요.';
      return {words:list,mode:mode.value};
    }};
  }
  function loginSettings(control,area) {
    finish();
    const login=doc.getElementById(area+'-auth-form');
    const panel=login.closest(panels);
    const defaults=routes.loginDefaults[area];
    const saved=pages.index?.logins[area] || {words:defaults};
    openManager('insert');
    const form=startForm('인증키 설정 수정');
    const heading=panel.querySelector('h2');
    form.append(element('strong',heading.textContent.trim()));
    let conditions,security;
    if (defaults) {
      const check=element('label',null,'check');
      security=element('input');
      security.type='checkbox';security.name='securityOnly';
      security.checked=!!saved.securityOnly;
      check.append(security,'보안키만 허용');
      const fields=element('div');
      form.append(check,fields);
      conditions=conditionFields(fields,saved,false);
      fields.append(element('p','승인된 활성 인증키에 적용됩니다. 대소문자를 구분하지 않으며 보안키는 항상 허용됩니다.'));
      const toggle=()=>{fields.hidden=security.checked;};
      security.onchange=toggle;
      toggle();
      form.append(button('기본 조건 복원','기본 조건 복원',()=>{
        security.checked=false;toggle();
        conditions.words.value=defaults.join(', ');conditions.mode.value='all';
      }));
    } else {
      form.append(element('p',area==='ledger'
        ? '보안키와 등록된 가계부 승인키만 사용할 수 있습니다. 승인키는 관리자 메뉴의 가계부 승인키에서 관리합니다.'
        : '보안키 전용입니다. 아래에서 인증 화면의 문구를 수정할 수 있습니다.'));
    }
    // Use the same fields as inline editing so the popup and the settings never diverge.
    const labels=[];
    for (const [name,el] of Object.entries({
      title:heading,description:panel.querySelector('.modal-heading p'),
      placeholder:login.querySelector('input[type=password]'),confirm:login.querySelector('button[type=submit]'),
      cancel:login.querySelector('button[type=button]'),denied:login.querySelector('[data-feedback=denied]')
    })) {
      if (!el?.dataset.cne) continue;
      const attr=name==='placeholder'?'placeholder':'text0';
      const key=el.dataset.cne+'.'+attr;
      if (!Object.hasOwn(originals,key)) continue;
      const input=fieldInput(form,promptNames[name],currentValue(key));
      input.name=name;input.maxLength=name==='description'?500:100;
      labels.push({input,el,key,attr});
    }
    submit(form,'적용',()=>{
      let rule;
      if (defaults) {
        rule=conditions.read();
        if (typeof rule==='string') {
          if (!security.checked) return rule;
          rule={words:defaults,mode:'all'};
        }
        if (security.checked) rule.securityOnly=true;
      }
      if (labels.some(({input})=>!['description','placeholder'].includes(input.name) && !input.value.trim()))
        return '제목과 버튼, 실패 문구를 입력해 주세요.';
      checkpoint();
      if (rule) {
        if (!rule.securityOnly && rule.mode==='all' && JSON.stringify(rule.words)===JSON.stringify(defaults))
          delete patch().logins[area];
        else patch().logins[area]=rule;
      }
      for (const {input,el,key,attr} of labels) {
        const value=input.value.trim();
        if (value===currentValue(key)) continue;
        write(key,value);
        if (attr==='placeholder') el.placeholder=value;
        else el.textContent=value;
      }
      login.querySelector('input[type=password]').value='';
      manager.close();
      status();
      openButton(control);
    });
  }
  function gateSettings(control, reopen=false) {
    const key=control.dataset.control, gate=pages[page()]?.gates[key];
    const copy={...CodeNoteAccess.defaults,...gate};
    const next=nextAction(control);
    finish();
    closeGate();
    openManager('insert');
    const form=startForm(gate?'인증키 설정 수정':'인증키 설정');
    const check=element('label',null,'check'), enabled=element('input');
    enabled.type='checkbox';
    enabled.checked=!!gate;
    check.append(enabled,gate?'이 버튼의 인증 사용':'이 버튼에 인증키 입력 화면 추가');
    form.append(check);
    const fields=element('div');
    form.append(fields);
    const conditions=conditionFields(fields,gate,true);
    fields.append(element('p','비워 두면 승인된 활성 인증키로 열립니다. 대소문자는 구분하지 않습니다.'));
    const inputs={};
    for (const [id,name] of Object.entries(promptNames)) {
      const input=inputs[id]=fieldInput(fields,name,copy[id]);
      input.maxLength=id==='description'?500:100;
      input.name=id;
    }
    const update=()=>{fields.hidden=!enabled.checked;};
    enabled.onchange=update;
    update();
    submit(form,'적용',()=>{
      const condition=conditions.read();
      const labels=Object.fromEntries(Object.entries(inputs).map(([id,input])=>[id,input.value.trim()]));
      if (enabled.checked) {
        if (typeof condition==='string') return condition;
        if (!labels.title || !labels.confirm || !labels.cancel || !labels.denied) return '제목, 확인·취소 버튼과 실패 문구를 입력해 주세요.';
      }
      checkpoint();
      if (enabled.checked) patch().gates[key]={...condition,...labels};
      else delete patch().gates[key];
      manager.close();
      status();
      if (enabled.checked && reopen) showGate(control,next);
      else openButton(control);
    });
  }
  function isPublicPanel(id) {
    return names.has(page()+'/'+id) && !/^(staff|phone|partner|contact|catalog|ledger|site-notice|recruit-closed)/.test(id);
  }
  function canGate(control,next) {
    if (!control || !next || ['staff_forensics_links','store_materials','ledger','ledger_user'].includes(page())) return false;
    if (control.closest('form') || control.matches('.back-mini,[download]')) return false;
    if (control.matches('[data-modal-target],[data-recruit-modal-target]')) return true;
    return canGuardLink(control.dataset.destination);
  }
  function canGuardLink(href) {
    if (!href) return false;
    const url=new URL(href,location.origin);
    if (!isSiteLink(url)) return url.protocol==='https:';
    if (href.startsWith('#')) return isPublicPanel(url.hash.slice(1));
    if (url.pathname==='/' && ['projects','featured-apps','academy-management','kiosk-management'].includes(url.hash.slice(1))) return true;
    const id=linkDestination(href);
    return !!id && names.has(id) && !id.includes('/') && id!=='index' && id!==page();
  }
  function showGate(control,next) {
    finish();
    closeGate();
    const gate=pages[page()].gates[control.dataset.control];
    const box=CodeNoteAccess.create(doc,gate);
    gateView={control,gate,next,box};
    box.addEventListener('cancel',event=>{event.preventDefault();finish(false);closeGate();});
    enableAuthField(box);
    box.showModal();
    box.querySelector('input').focus();
    status();
  }
  function promptEditor(el) {
    const {control,gate,next,box}=gateView;
    const field=el.dataset.promptField;
    const old=gate[field] ?? CodeNoteAccess.defaults[field];
    const label=element('label',promptNames[field]), input=element('textarea');
    input.maxLength=field==='description'?500:100;
    input.value=old;
    input.rows=1;
    label.append(input);
    const a=active={el,old,input,dirty:false,required:!['description','placeholder'].includes(field),update:value=>{
      gate[field]=value;
      if (field==='placeholder') box.querySelector('input').placeholder=value;
      else el.textContent=value;
      if (field==='description') el.hidden=!value;
    }};
    input.oninput=()=>{a.dirty=true;status();};
    const actions=element('div',null,'actions');
    actions.append(button('완료','수정 완료',()=>finish(),'primary'),button('취소','수정 취소',()=>finish(false)),
      button('인증키 설정','인증키 설정',()=>gateSettings(control,true)),
      button('삭제','인증 화면 삭제',()=>{
        if (!confirm('이 버튼에서 추가 인증 화면을 삭제할까요?')) return;
        finish(false);closeGate();checkpoint();delete patch().gates[control.dataset.control];status();openButton(control);
      },'remove'));
    editor.hidden=false;
    editor.classList.add('expanded');
    editor.append(label,actions);
    if (field==='confirm' || field==='cancel') {
      const forward=button('다음 화면으로 이동','다음 화면으로 이동',()=>{
        finish();
        if (field==='cancel') return closeGate();
        checkLogin(box,'/try-access',{gate},()=>{closeGate();next.run();});
      },'navigate');
      forward.append(element('small',field==='confirm'?next.label:'이전 화면'));
      editor.append(forward);
    }
    input.focus({preventScroll:true});input.select();
    position();
  }
  function enableAuthField(container) {
    const input=container.querySelector('input[type=password]');
    if (!input) return;
    input.readOnly=false;
    input.maxLength=256;
    input.dataset.testKey='';
    input.setAttribute('autocapitalize','none');
    const hint=doc.createElement('button');
    hint.type='button';hint.className='cn-input-edit';hint.textContent='입력 안내 수정';
    hint.dataset.promptField='placeholder';
    input.after(hint);
  }
  async function checkLogin(container,url,extra,success) {
    const input=container.querySelector('input[type=password]');
    const error=container.querySelector('.admin-popup-error,[role=alert]');
    const fail=(kind,fallback)=>{
      const text=container.querySelector('[data-feedback="'+kind+'"]')?.textContent || fallback;
      if (error) {error.textContent=text;error.hidden=false;}
      else message(text,true);
      input.focus();
    };
    const code=input.value.trim();
    input.value='';
    if (!code) return fail('missing','인증키를 입력해 주세요.');
    if (error) error.hidden=true;
    let result;
    await task(async()=>{
      try {
        const res=await fetch('/api/homepage'+url,{method:'POST',cache:'no-store',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({...extra,code})});
        if (!res.ok) {
          if (res.status===401 || res.status===403) return fail('denied',extra.gate?.denied || '인증불가');
          throw Error();
        }
        const data=await res.json();
        if (data.status==='ok') result=data;
        else fail('denied','인증불가');
      } catch (_) {fail('offline','인증을 확인할 수 없습니다. 다시 시도해 주세요.');}
    });
    if (result && container.isConnected) success(result);
  }
  function loginAction(control) {
    const form=control.matches('button[type=submit]') && control.form;
    if (!form || !form.querySelector('[data-test-key]')) return;
    const area=form.id.replace(/-auth-form$/,'');
    const id=area==='ledger'?'ledger':area==='staff-hq'?'store_materials':
      area==='staff-codenote'?null:'index/'+afterLogin[form.id];
    return {label:names.get(id) || '다운로드 인증 확인',run:()=>{
      const rule=pages.index?.logins[area] || (routes.loginDefaults[area] && {words:routes.loginDefaults[area]});
      checkLogin(form,'/try-login/'+area,{rule},result=>{
        if (area==='staff-codenote') return message('인증확인 · 편집 중에는 파일을 내려받지 않습니다.');
        if (area==='recruit-admin') {
          for (const item of doc.querySelectorAll('#homepage-edit-menu,#ledger-key-menu')) item.hidden=!result.manager;
          doc.getElementById('ledger-key-menu').parentElement.classList.toggle('with-ledger-keys',result.manager);
        }
        if (area==='phone' || area==='partner') {
          const tools=doc.getElementById(area+'-tools');
          for (const item of tools.querySelectorAll('[data-file-manager]')) item.hidden=!result.manager;
        }
        go(area==='ledger' && !result.manager?'ledger_user':id);
      });
    }};
  }

  // Keep a single sandboxed document. Build each replacement offscreen, then
  // swap the root in one operation. No frame navigation or image-load barrier.
  function prepare(key,result,panel) {
    const source = new DOMParser().parseFromString(result.html,'text/html');
    if (!source.body?.firstElementChild) throw Error('편집할 화면이 비어 있습니다.');
    if (panel && !Array.from(source.querySelectorAll(panels)).some(el=>
        (el.dataset.modalPanel || el.dataset.recruitModalPanel)===panel)) {
      throw Error('해당 화면을 찾지 못했습니다.');
    }
    // Only the parent editor can navigate. Leave no native links in the
    // canvas, including on touch, keyboard activation or an interrupted drag.
    for (const link of source.querySelectorAll('a[href]')) {
      link.dataset.destination=link.getAttribute('href');
      link.removeAttribute('href');
      link.removeAttribute('target');
      link.setAttribute('role','button');
      link.tabIndex=0;
    }
    for (const el of source.querySelectorAll('script,iframe,base,object,embed,meta[http-equiv]')) el.remove();
    for (const el of source.querySelectorAll('*')) {
      for (const name of el.getAttributeNames()) if (name.startsWith('on')) el.removeAttribute(name);
    }
    for (const link of source.querySelectorAll('link[rel=stylesheet]')) {
      const path=new URL(link.getAttribute('href'),location.href).pathname;
      if (!Object.hasOwn(styles,path)) continue;
      const style=source.createElement('style');
      style.textContent=styles[path];
      if (link.media) style.media=link.media;
      link.replaceWith(style);
    }
    for (const img of source.images) {
      const file = files.get(img.getAttribute('src'));
      if (file) img.src=file.url;
      img.loading='lazy';
      img.decoding='async';
    }
    if (key==='staff_forensics_links') source.body.firstElementChild.classList.add('cn-links');
    source.head.append(element('style',css));
    source.querySelectorAll('button[disabled]').forEach(button=>button.disabled=false);
    source.querySelectorAll('input,textarea').forEach(input=>{input.readOnly=true;input.autocomplete='off';});
    for (const el of source.querySelectorAll('#homepage-edit-menu,#ledger-key-menu,[data-file-manager]')) el.hidden=false;
    source.getElementById('ledger-key-menu')?.parentElement.classList.add('with-ledger-keys');
    const announcement=source.getElementById('site-notice-content');
    if (announcement) announcement.textContent=notice;
    for (const el of source.querySelectorAll('[data-pos],[data-item]')) el.draggable=true;
    return source;
  }
  function mount(source,fields) {
    const next=frame.contentDocument;
    if (!next?.documentElement) throw Error('편집 영역을 열지 못했습니다. 다시 시도해 주세요.');
    const previous=doc;
    const policy=next.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
    const node=next.adoptNode(source.documentElement);
    if (policy) node.querySelector('head').prepend(policy.cloneNode(true));
    next.replaceChild(node,next.documentElement);
    doc=next;
    if (doc!==previous) bindDocument();
    embedded.clear();
    originals={...fields};
    const bike=doc.querySelector('.bike-filter');
    if (bike) bike.hidden=false;
    const tab=doc.querySelector('.platform-tab.active') || doc.querySelector('.platform-tab,.bike-filter [data-screen]');
    if (tab) selectPlatform(tab);
    for (const form of doc.querySelectorAll('form[id$="-auth-form"]')) enableAuthField(form);
  }
  async function load(id, refresh=false, scroll, focusItem) {
    if (!names.has(id)) return;
    closeGate();
    if (doc) {
      for (const field of doc.querySelectorAll('[data-test-key]')) field.value='';
      for (const error of doc.querySelectorAll('form[id$="-auth-form"] .admin-popup-error')) error.hidden=true;
    }
    if (arranging()) selectMode(false);

    const [key,panel] = id.split('/');
    const position = scroll || (id === current ? getScroll() : {y:0,popup:0});
    const replace=!doc || key!==page() || refresh;
    const needsLinks=id==='index/staff-forensics-resources';
    if (current && (replace || needsLinks)) {
      switching=true;
      document.body.classList.add('switching');
      status();
    }
    const [result,resources]=await Promise.all([
      replace ? preview(key) : null,
      needsLinks ? preview('staff_forensics_links') : null
    ]);
    if (replace) mount(prepare(key,result,panel),result.fields);
    if (resources) {
      // This list is served separately on the live site. Keep its own patch IDs
      // when editing it directly inside the authenticated resources popup.
      const source=new DOMParser().parseFromString(resources.html,'text/html');
      const grid=source.querySelector('.staff-resource-grid');
      for (const node of grid.querySelectorAll('[data-control],[data-cne]')) {
        if (node.dataset.cne) embedded.add(node.dataset.cne);
        if (node.dataset.control) embedded.add(node.dataset.control);
        node.removeAttribute('data-item');
        node.removeAttribute('data-owner-group');
        node.removeAttribute('href');
      }
      Object.assign(originals,resources.fields);
      doc.getElementById('staff-forensics-links').replaceChildren(...grid.children);
    }
    current = id;
    selector.value = id;
    const modal = doc.querySelector('#home-modal,#recruit-modal');
    if (modal) {
      modal.hidden = !panel;
      modal.classList.toggle('is-open',!!panel);
      modal.setAttribute('aria-hidden',String(!panel));
      doc.body.classList.toggle('modal-open',!!panel);
      for (const el of modal.querySelectorAll(panels))
        el.hidden = (el.dataset.modalPanel || el.dataset.recruitModalPanel) !== panel;
    }
    root = panel ? modal.querySelector('[data-modal-panel]:not([hidden]),[data-recruit-modal-panel]:not([hidden])') : doc.body;
    if (!root) throw Error('해당 화면을 찾지 못했습니다.');
    doc.documentElement.scrollTop = position.y;
    if (panel) root.parentElement.scrollTop = position.popup;
    if (focusItem) {
      const target = doc.querySelector('[data-item="'+focusItem+'"],[data-pos="'+focusItem+'"],[data-control="'+focusItem+'"]');
      if (target) {
        target.scrollIntoView({block:'center'});
        target.classList.add('cn-selected');
        setTimeout(()=>target.classList.remove('cn-selected'),1200);
      }
    }
  }
  function go(id) {
    if (busy || !names.has(id)) return;
    if (id===current) {finish();closeGate();return;}
    finish();
    task(async () => {
      const previous = {id:current,scroll:getScroll()};
      await load(id);
      trail.push(previous);
    });
  }
  function refresh(focusItem) {
    task(()=>load(current,true,null,focusItem));
  }
  function destination(el) {
    const next = afterLogin[el.closest('button[type=submit]')?.form?.id];
    if (next) return 'index/' + next;
    const link = el.closest('[data-modal-target],[data-recruit-modal-target],a[data-destination]');
    if (!link) return;
    const target = link.dataset.modalTarget || link.dataset.recruitModalTarget;
    if (target) return page() + '/' + target;
    return linkDestination(link.dataset.destination);
  }
  function linkDestination(href) {
    if (!href) return;
    if (href.startsWith('#')) return page() + '/' + href.slice(1);
    const url = new URL(href,location.origin);
    if (!isSiteLink(url)) return;
    let path;
    try {path=decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g,'');} catch {return;}
    if (path==='staff/ledger') return 'index/ledger-auth';
    if (path==='staff/store-materials') return 'index/staff-hq-auth';
    if (!path) {
      const contact=url.searchParams.get('contact'),staff=url.searchParams.get('staff');
      if (contact==='ledger') return 'index/ledger-auth';
      if (contact==='menu') return 'index/contact-menu';
      if (contact==='admin') return 'index/contact-admin-auth';
      if (staff==='auth') return 'index/staff-auth';
      if (staff==='menu') return 'index/staff-select';
      if (staff==='hq-auth') return 'index/staff-hq-auth';
      if (staff==='resources') return 'index/staff-resources';
    }
    const name = !path ? 'index' : path === 'recruit' ? 'recruit' :
      Object.keys({...routes.builtins,...pages}).find(k=>slug(k)===path || routes.builtins[k]===path || pages[k]?.aliases?.includes(path));
    const withPanel = name + '/' + url.hash.slice(1);
    return names.has(withPanel) ? withPanel : name;
  }
  function selectPlatform(tab) {
    const isBike = tab.hasAttribute('data-screen');
    for (const control of doc.querySelectorAll(isBike ? '.bike-filter [data-screen]' : '.platform-tab')) {
      const active = control === tab;
      const panel = isBike ? doc.getElementById(control.dataset.screen) :
        doc.querySelector('.platform-panel[data-panel="' + control.dataset.platform + '"]');
      control.classList.toggle('active',active);
      control.setAttribute('aria-selected',String(active));
      if (panel) {
        panel.hidden = !active;
        panel.classList.toggle('active',active);
      }
    }
  }
  const labels = {H1:'대표 제목', H2:'제목', H3:'소제목', H4:'소제목', P:'본문', SMALL:'설명',
    STRONG:'강조 문구', TH:'열 제목', BUTTON:'버튼', A:'링크 문구', LI:'목록', SUMMARY:'펼침 제목',
    TITLE:'브라우저 제목', LABEL:'입력 항목', OPTION:'선택 항목', image:'이미지', alt:'이미지 설명',
    placeholder:'입력 안내', 'aria-label':'접근성 설명', title:'도움말', href:'연결 주소', content:'검색 설명', notice:'공지 내용'};
  const groupNames = {badge:'배지', menu:'메뉴', row:'항목', card:'카드', section:'섹션', list:'항목'};

  function pick(node) {
    if (!node) return;
    if (node.id === 'site-notice-content') return 'notice';
    const prefix = node.dataset.cne + '.';
    for (const attr of ['image','text0','placeholder','href','alt','aria-label','title','content'])
      if (Object.hasOwn(originals,prefix+attr)) return prefix+attr;
  }
  function textNodes(node) {
    return Array.from(node.childNodes).filter(child=>child.nodeType===3 && child.data.trim());
  }
  function hit(event) {
    return event.target?.nodeType===1 ? event.target : event.target?.parentElement;
  }
  function clicked(event) {
    const el = hit(event)?.closest('[data-cne],#site-notice-content');
    if (!el) return;
    const key = pick(el);
    if (!key?.endsWith('.text0')) return {el,key};
    const nodes = textNodes(el);
    if (nodes.length>1) {
      const range = doc.createRange();
      for (let i=0;i<nodes.length;i++) {
        range.selectNodeContents(nodes[i]);
        if (range.getClientRects && Array.from(range.getClientRects()).some(r=>
            event.clientX>=r.left && event.clientX<=r.right && event.clientY>=r.top && event.clientY<=r.bottom))
          return {el,key:el.dataset.cne+'.text'+i};
      }
    }
    return {el,key};
  }
  // Match the public site's navigation without executing form submissions or downloads.
  function nextAction(control) {
    const login=loginAction(control);
    if (login) return login;
    if (control.id==='calendar-toggle') {
      const calendar=doc.getElementById('calendar-view');
      return {label:calendar.hidden?'캘린더':'가계부',run:()=>{
        calendar.hidden=!calendar.hidden;
        doc.getElementById('ledger-view').hidden=!calendar.hidden;
        control.setAttribute('aria-pressed',String(!calendar.hidden));
      }};
    }
    if (control.id==='cash-button' || control.id==='box-close') {
      const box=doc.getElementById('safebox');
      return {label:box.open?'가계부':'세이프박스',run:()=>box.open?box.close():box.showModal()};
    }
    if (control.id==='recruit-entry-link') {
      return {label:'인재채용',run:async()=>{
        let enabled;
        await task(async()=>{const res=await fetch('/api/recruit/status',{cache:'no-store'});
          if (!res.ok) throw Error('채용 상태를 확인하지 못했습니다.');
          enabled=(await res.json()).enabled;});
        if (typeof enabled==='boolean') go(enabled?'recruit':'index/recruit-closed');
      }};
    }
    const screen = id => ({label:names.get(id), run:()=>go(id)});
    const pageTargets = {
      'homepage-edit-menu':'index', 'recruit-once-button':'recruit', 'notice-hide-today':'index'
    };
    if (Object.hasOwn(pageTargets,control.id)) return screen(pageTargets[control.id]);
    if (control.matches('[data-modal-close],[data-recruit-modal-close]')) return screen(page());
    if (control.matches('.platform-tab,[data-screen]')) {
      return {label:control.textContent.trim(),run:()=>selectPlatform(control)};
    }
    if (control.matches('summary')) {
      const details=control.closest('details');
      if (details) return {label:details.open?'접기':'펼치기',run:()=>{details.open=!details.open;}};
    }
    if (control.id==='catalog-add' || control.id==='catalog-cancel') {
      const opening=control.id==='catalog-add';
      return {label:opening?'인증키 추가':'인증키 목록',run:()=>{
        doc.getElementById('catalog-view').hidden=opening;
        doc.getElementById('catalog-editor').hidden=!opening;
        root.parentElement.scrollTop=0;
      }};
    }
    const id=destination(control);
    if (id && names.has(id) && id!==current) return screen(id);
    const href=control.dataset.destination;
    if (!href || href==='#' || control.hasAttribute('download')) return;
    const url=new URL(href,location.origin);
    if (url.origin===location.origin && url.hash && (id===current || href.startsWith('#'))) {
      const anchor=doc.getElementById(url.hash.slice(1));
      if (anchor) return {label:'해당 위치',run:()=>{
        for (const ancestor of doc.querySelectorAll('details')) if (ancestor.contains(anchor)) ancestor.open=true;
        anchor.scrollIntoView({block:'start'});
      }};
    }
    if (id===current) return {label:names.get(id),run:()=>{doc.documentElement.scrollTop=0;}};
    if (url.protocol==='https:' && !isSiteLink(url) && page()!=='staff_forensics_links'
        && !/\.(zip|exe|apk|dmg|msi|pdf|pkg)$/i.test(url.pathname)) {
      return {label:url.hostname+' · 새 탭',run:()=>window.open(url.href,'_blank','noopener,noreferrer')};
    }
  }

  function buttonParts(control) {
    const parts=[];
    for (const el of [control,...control.querySelectorAll('[data-cne]')]) {
      if (!el.dataset.cne || el.closest('[data-control]')!==control) continue;
      const prefix=el.dataset.cne+'.';
      for (let i=0;Object.hasOwn(originals,prefix+'text'+i);i++)
        parts.push({el,key:prefix+'text'+i});
      if (Object.hasOwn(originals,prefix+'image')) parts.push({el,key:prefix+'image'});
    }
    return parts;
  }
  function openButton(control,target) {
    const parts=buttonParts(control);
    const best=parts.find(part=>part.key===target?.key)
      || parts.find(part=>part.el.matches('strong,h2,h3') && !part.el.closest('[aria-hidden=true]'))
      || parts.find(part=>!part.el.closest('[aria-hidden=true]') && !part.key.endsWith('.image'))
      || parts[0];
    if (best) return edit(best.el,best.key);
    const fallback=pick(control);
    if (fallback) return edit(control,fallback);
    const next=nextAction(control);
    if (next) next.run();
    else message('이 버튼에는 편집할 문구가 없습니다.');
  }

  function removeButton(control) {
    const entry=control.matches('[data-modal-target="contact-admin-auth"],[data-modal-target="contact-menu"],#homepage-edit-menu,#recruit-admin-confirm');
    const label=control.textContent.trim().replace(/\s+/g,' ').slice(0,46) || '선택한 항목';
    const authNote=pages[page()]?.gates[control.dataset.control]?'\n연결된 화면의 인증 조건은 유지됩니다.':'';
    const help=entry?'\n관리자 메뉴를 삭제한 경우 '+location.origin+'/?contact=admin 에서 다시 인증할 수 있습니다.':'';
    if (!confirm('‘'+label+'’ 버튼을 삭제할까요?\n연결된 화면은 유지되며 관리에서 버튼을 복원할 수 있습니다.'+authNote+help)) return;
    finish(false);
    checkpoint();
    patch(control.dataset.control).deleted.push(control.dataset.control);
    refresh();
  }
  function restoreButton(id) {
    checkpoint();
    patch(id).deleted=patch(id).deleted.filter(key=>key!==id);
    manager.close();
    refresh(id);
  }
  function handleClick(event) {
    const el=hit(event);
    if (!el || el.closest('cn-edit')) return;
    if (el.matches('[data-test-key]') && !busy) {finish();return;}
    event.preventDefault();
    if (busy) return;
    if (gateView) {
      finish();
      const field=el.closest('[data-prompt-field]');
      if (field) promptEditor(field);
      return;
    }
    if (el.matches('.cn-input-edit')) {
      const input=el.previousElementSibling;
      return edit(input,input.dataset.cne+'.placeholder');
    }
    if (arranging()) return chooseBlock(el);
    finish();
    if (el.matches('.home-modal-backdrop,.recruit-modal-backdrop')) return go(page());
    const target=clicked(event);
    const control=el.closest('[data-control]');
    if (control && target?.key && target.el.closest('[data-control]')===control &&
        /\.(text[0-9]+|image)$/.test(target.key)) return edit(target.el,target.key);
    if (control) return openButton(control,target);
    if (target) edit(target.el,target.key);
  }

  function position() {
    if (!active) return;
    const {el,inline,control} = active;
    const rect = (inline || el || control).getBoundingClientRect(), frameBox = frame.getBoundingClientRect();
    const viewport = window.visualViewport;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    const x = viewport?.offsetLeft || 0, y = viewport?.offsetTop || 0;
    const w = editor.offsetWidth, h = editor.offsetHeight;
    const mid = frameBox.left+rect.left+rect.width/2;
    const below = frameBox.top+rect.bottom+10, above = frameBox.top+rect.top-h-10;
    const visible = rect.width && rect.height && rect.bottom>0 && rect.top<frameBox.height;
    const top = visible ? (below+h<y+height ? below : above) : y+(height-h)/2;
    editor.style.top = Math.max(y+6,Math.min(y+height-h-6,top))+'px';
    editor.style.left = Math.max(x+6,Math.min(x+width-w-6,(visible ? mid : x+width/2)-w/2))+'px';
  }
  function titleFor(el,key) {
    const attr = key.split('.')[1] || 'notice';
    const property = el.getAttribute('property');
    if (property) return {'og:title':'공유 제목','og:description':'공유 설명','og:site_name':'공유 사이트 이름'}[property] || property;
    if (el.dataset.feedback) return {pending:'인증 대기',denied:'인증 실패',missing:'미입력 안내',offline:'연결 오류'}[el.dataset.feedback];
    if (el.tagName==='TD') {
      const headers=el.closest('table').tHead?.rows[0]?.cells;
      return headers?.[el.cellIndex]?.textContent || '내용';
    }
    return labels[attr] || labels[el.tagName] || '문구';
  }
  function write(key,value) {
    if (key==='notice') notice=value;
    else if (originals[key]===value) delete patch(key).values[key];
    else patch(key).values[key]=value;
  }
  function finish(commit=true) {
    if (!active) return;
    const a=active;
    const {el,key,inline,input,original,old,attr}=a;
    let value=inline ? (inline.innerText ?? inline.textContent) : input ? input.value : old;
    if (!commit || !a.dirty) value=old;
    if (a.required && !value.trim()) value=old || original;
    if (value.length>20000) {message('문구는 20,000자까지 입력할 수 있습니다.',true);value=old;}
    if (value!==old) {checkpoint();if (a.update) a.update(value);else write(key,value);}
    if (inline) {
      const node=doc.createTextNode(value || '\u200b');
      inline.replaceWith(node);
      if (value.includes('\n')) el.style.whiteSpace='pre-line';
      for (const parent of a.dragParents) parent.draggable=true;
    } else if (attr?.startsWith('text')) {
      const node=textNodes(el)[Number(attr.slice(4))];
      if (node) node.data=node.data.replace(/\S[\s\S]*\S|\S/,()=>value || '\u200b');
    } else if (key==='notice') el.textContent=value;
    else if (!a.update && !['image','href'].includes(attr)) el.setAttribute(attr,value);
    (a.control || el).classList.remove('cn-selected');
    el.classList.remove('cn-part');
    active=null;
    editor.hidden=true;
    editor.replaceChildren();
    status();
  }
  function changeField(el,key,value) {
    finish();
    checkpoint();
    write(key,value);
    refresh(el.dataset.pos);
  }
  function edit(el,key) {
    if (!key || busy) return;
    if (key.endsWith('.href') && !el.hasAttribute('data-control')) return linkDialog(el,key);
    finish();

    if (manager.open) manager.close();
    const old=currentValue(key), original=key==='notice'?previousNotice:originals[key];
    const attr=key.split('.')[1] || 'notice';
    const isText=attr.startsWith('text');
    const required=isText && el.matches('[data-modal-target="contact-menu"],[data-modal-target="contact-admin-auth"],#recruit-admin-confirm,#homepage-edit-menu');
    const control=el.closest('[data-control]');
    const a=active={key,attr,el,old,original,required,control,dirty:false,dragParents:[]};
    const visible=!el.closest('head,[hidden],[data-removed]') && root.contains(el);
    const target=isText && textNodes(el)[Number(attr.slice(4))];
    const inline=visible && !control && target && !el.closest(controls+',select,textarea,option');
    const actions=element('div',null,'actions');
    editor.hidden=false;
    editor.classList.toggle('expanded',!inline);
    const mark=()=>{a.dirty=true;status();position();};
    if (inline) {
      const node=a.inline=doc.createElement('cn-edit');
      node.textContent=old;
      node.setAttribute('contenteditable','plaintext-only');
      if (node.contentEditable==='inherit') node.contentEditable='true';
      node.setAttribute('role','textbox');
      node.setAttribute('aria-label',titleFor(el,key));
      node.setAttribute('spellcheck','false');
      for (let p=el;p;p=p.parentElement) if (p.draggable) {a.dragParents.push(p);p.draggable=false;}
      const raw=target.data;
      target.replaceWith(raw.slice(0,raw.length-raw.trimStart().length),node,raw.slice(raw.trimEnd().length));
      node.oninput=mark;
      node.addEventListener('paste',event=>{
        event.preventDefault();
        const sel=doc.getSelection();
        if (!sel.rangeCount) return;
        const range=sel.getRangeAt(0);
        range.deleteContents();
        const text=doc.createTextNode(event.clipboardData.getData('text/plain'));
        range.insertNode(text);
        sel.collapse(text,text.length);
        mark();
      });
      node.focus({preventScroll:true});
      const range=doc.createRange();
      range.selectNodeContents(node);
      const sel=doc.getSelection();
      sel.removeAllRanges();sel.addRange(range);
    } else {
      (control || el).classList.add('cn-selected');
      if (control && el!==control) el.classList.add('cn-part');
      const parts=control ? buttonParts(control) : [];
      if (parts.length>1) {
        const select=element('select',null,'button-parts');
        select.setAttribute('aria-label','버튼에서 수정할 부분');
        for (const part of parts) {
          const sample=part.key.endsWith('.image')?'사진':String(currentValue(part.key) || '(빈 문구)').trim().slice(0,35);
          select.add(new Option(titleFor(part.el,part.key)+' · '+sample,part.key));
        }
        select.value=key;
        select.onchange=()=>{
          const part=parts.find(p=>p.key===select.value);
          if (part) edit(part.el,part.key);
        };
        editor.append(select);
      }
      const label=element('label',control && isText ?
        (el===control?'버튼 문구':el.matches('strong,h2,h3')?'제목':el.matches('small,p')?'설명':'버튼 문구') : titleFor(el,key));
      editor.append(label);
      if (attr==='href') {
        label.append(button(old || '링크 설정','연결 주소 편집',()=>linkDialog(el,key)));
      } else if (attr==='image') {
        const img=element('img');
        img.src=el.src;
        img.alt=el.alt;
        const file=imageInput(file=>changeField(el,key,registerImage(file)));
        label.append(img,file);
      } else {
        const input=a.input=element('textarea');
        input.value=old;input.maxLength=20000;
        input.rows=attr==='notice'?6:Math.min(6,Math.max(1,Math.ceil(old.length/30)));
        input.oninput=mark;
        input.setAttribute('aria-label',label.textContent);
        label.append(input);
        input.focus({preventScroll:true});
        input.select();
      }
    }
    actions.append(button('완료','수정 완료',()=>finish(),'primary'),button('취소','수정 취소',()=>finish(false)));
    if (old!==original) actions.append(button('기본값','기본값 복원',()=>{finish(false);changeField(el,key,original);}));
    if (!control && old && !required) actions.append(button('삭제','선택한 내용 지우기',()=>{finish(false);changeField(el,key,'');},'remove'));
    if (control && el!==control && isText && old && !required)
      actions.append(button('문구 삭제','이 문구만 삭제',()=>{finish(false);changeField(el,key,'');},'remove'));
    if (control && attr==='image') actions.append(button('사진만 삭제','사진만 삭제',()=>{finish(false);changeField(el,key,'');},'remove'));
    const item=el.closest('[data-item]');
    if (item && !control) actions.append(button('항목','항목 추가 및 순서 변경',()=>openManager('structure',item.dataset.item)));
    const link=el.closest('a,button');
    const hrefKey=link?.dataset.cne+'.href';
    if (Object.hasOwn(originals,hrefKey) && key!==hrefKey) {
      actions.append(button('링크','연결 주소 편집',()=>linkDialog(link,hrefKey)));
    }
    const block=el.closest('[data-pos]');
    if (block) actions.append(button('배치','정렬과 크기',()=>layoutEditor(block)));
    if (attr==='image') layoutEditor(el);
    const next=control && nextAction(control);
    const gate=control && pages[page()]?.gates[control.dataset.control];
    const area=loginArea(control);
    if (area && !gate) {
      actions.append(button('인증키 설정','인증키 설정',()=>loginSettings(control,area)));
    } else if (gate || canGate(control,next)) {
      actions.append(button(gate?'인증키 설정':'인증키','인증키 설정',()=>gateSettings(control)));
    }
    if (control) actions.append(button(el===control?'삭제':'버튼 삭제','버튼 삭제',()=>removeButton(control),'remove'));
    editor.append(actions);
    if (next) {
      const dest=destination(control)?.split('/')[0];
      if (!gate && !control.form && dest && dest!==page() && names.has(dest)) preview(dest);
      const navigate=button('다음 화면으로 이동','다음 화면으로 이동',()=>{
        finish();
        if (gate) showGate(control,next);
        else next.run();
      },'navigate');
      navigate.append(element('small',gate?(gate.title || '인증키 확인'):next.label));
      editor.append(navigate);
    }
    position();
  }
  function layoutEditor(el) {
    if (!el.dataset.pos || editor.querySelector('.layout')) return;
    const key=el.dataset.pos, photo=el.tagName==='IMG';
    editor.classList.add('expanded');
    const group=element('div',null,'layout');
    const alignment=pages[page()]?.align[key];
    for (const [value,title] of [['left','왼쪽'],['center','가운데'],['right','오른쪽'],['','기본']]) {
      const b=button(title,title+' 배치',()=>{
        finish(); checkpoint();
        delete patch().offsets[key];
        if (value) patch().align[key]=value;
        else {delete patch().align[key];delete patch().widths[key];}
        refresh(key);
      });
      b.setAttribute('aria-pressed',String((alignment || '')===value));
      group.append(b);
    }
    if (photo) {
      const slider=element('input'), size=element('span');
      slider.type='range';slider.min=10;slider.max=100;slider.step=5;
      slider.value=pages[page()]?.widths[key] || 70;
      slider.setAttribute('aria-label','사진 너비');
      size.id='size';size.textContent=slider.value+'%';
      slider.oninput=()=>{
        size.textContent=slider.value+'%';
        el.style.setProperty('width',slider.value+'%','important');
        el.style.setProperty('height','auto','important');
      };
      slider.onchange=()=>{
        finish();checkpoint();patch().widths[key]=Number(slider.value);refresh(key);
      };
      group.append(slider,size);
    }
    editor.append(group);
    position();
  }

  function registerImage(file) {
    const path='/homepage/images/'+uid()+uid();
    files.set(path,{file,url:URL.createObjectURL(file)});
    return path;
  }
  function validImage(file) {
    return file && ['image/jpeg','image/png','image/webp'].includes(file.type) && file.size<=8*1024*1024;
  }
  function imageInput(callback) {
    const picker=element('input');
    picker.type='file';
    picker.accept='image/jpeg,image/png,image/webp';
    picker.onchange=()=>{
      const file=picker.files[0];
      if (!validImage(file)) return message('8MB 이하의 JPG, PNG, WebP 이미지를 선택해 주세요.',true);
      callback(file);
    };
    return picker;
  }
  function addItem(group,type,values={},target=null) {
    const id=uid(), data=patch();
    (data.added[group] ??= []).push(id);
    if (type) data.types[id]=type;
    for (const [attr,value] of Object.entries(values)) data.values[id+'.'+attr]=value;
    if (target) data.moves.push({item:id,...target});
    return id;
  }
  function insert(type,values={},group=stage()?.dataset.group,target=null) {
    if (!group) return;
    manager.close();
    checkpoint();
    const id=addItem(group,type,values,target);
    refresh(id);
  }
  function fieldInput(form,text,value='',placeholder='') {
    const label=element('label',text), input=element('input');
    input.value=value;input.placeholder=placeholder;input.autocomplete='off';
    label.append(input);form.append(label);
    return input;
  }
  function submit(form,text,action) {
    const error=element('p','','error'), b=element('button',text,'primary');
    b.type='submit';error.setAttribute('role','alert');
    form.append(error,b);
    form.onsubmit=e=>{
      e.preventDefault();
      const problem=action();
      if (problem) error.textContent=problem;
    };
  }
  function startForm(title) {
    const form=element('form');
    items.replaceChildren(element('h2',title),form);
    return form;
  }
  function pageForm(key) {
    const custom=key?.startsWith('custom_');
    const form=startForm(key?'페이지 설정':'새 페이지 만들기');
    const name=fieldInput(form,'페이지 이름',names.get(key) || '','예시  데이터 복구');
    name.maxLength=100;name.required=true;
    if (key && !custom) name.readOnly=true;
    const path=fieldInput(form,'페이지 주소',key?slug(key):'','appblock');
    path.required=true;path.maxLength=65;path.spellcheck=false;
    const url=element('p');
    const clean=()=>path.value.trim().replace(/^\//,'').toLowerCase();
    path.oninput=()=>url.textContent=location.origin+'/'+clean();
    path.oninput();
    form.append(url);
    const link=element('input');
    link.type='checkbox';
    const group=stage()?.dataset.group;
    if (!key && group) {
      link.checked=true;
      const label=element('label',null,'check');
      label.append(link,'현재 화면에 이 페이지로 이동하는 버튼 추가');
      form.append(label);
    }
    if (key) form.append(element('p','기존 주소로 방문해도 새 주소로 연결됩니다.'));
    submit(form,key?'변경 적용':'페이지 만들기',()=>{
      const next=clean();
      if (!name.value.trim()) return '페이지 이름을 입력해 주세요.';
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(next) || next.length>64)
        return '주소는 영문 소문자, 숫자, 단어 사이의 하이픈으로 64자 이내로 입력해 주세요.';
      if (routes.reserved.includes(next) || Object.keys({...routes.builtins,...pages}).some(k=>k!==key &&
        [routes.builtins[k],slug(k),...(pages[k]?.aliases || [])].includes(next))) return '이미 사용 중인 주소입니다.';
      checkpoint();
      const id=key || 'custom_'+uid();
      const previous=slug(id);
      const data=pages[id] ??= blank();
      if (!key || custom) data.name=name.value.trim();
      if (previous && previous!==next && !data.aliases.includes(previous)) data.aliases.push(previous);
      data.aliases=data.aliases.filter(s=>s!==next);
      data.slug=next;
      if (!key && link.checked && group) addItem(group,'button',{text0:data.name,href:'/'+next});
      updateScreens();
      manager.close();
      if (id===page()) refresh();
      else go(id);
    });
    (key?path:name).focus();
  }
  function pageSettings() {
    const create=button('＋ 새 페이지 만들기','새 페이지 만들기',()=>pageForm(),'primary');
    items.replaceChildren(create);
    const list=Object.keys({...routes.builtins,...pages}).filter(k=>slug(k));
    if (list.includes(page())) list.unshift(...list.splice(list.indexOf(page()),1));
    for (const key of list) {
      const row=element('div',null,'line');
      const title=element('strong',names.get(key)+'  /'+slug(key));
      title.onclick=()=>{manager.close();go(key);};
      row.append(title,button('주소 수정','페이지 주소 수정',()=>pageForm(key)));
      items.append(row);
    }
  }
  function linkDialog(link,key) {
    finish();
    openManager('insert');
    const form=startForm(link?'연결 주소 수정':'버튼 추가');
    const caption=link?null:fieldInput(form,'버튼 문구','','자세히 보기');
    const choose=element('select');
    choose.setAttribute('aria-label','연결할 페이지');
    choose.add(new Option('페이지 선택 또는 주소 직접 입력',''));
    choose.add(new Option('메인 화면','/'));
    for (const id of Object.keys({...routes.builtins,...pages})) if (slug(id))
      choose.add(new Option(names.get(id)+'  /'+slug(id),'/'+slug(id)));
    for (const panel of doc.querySelectorAll(panels)) {
      const id=panel.dataset.modalPanel || panel.dataset.recruitModalPanel;
      if (isPublicPanel(id)) choose.add(new Option('팝업 · '+names.get(page()+'/'+id),'#'+id));
    }
    if (link) choose.add(new Option('기존 연결 복원',originals[key]));
    form.append(choose);
    const input=fieldInput(form,'연결 주소',link?currentValue(key):'','/appblock 또는 https://…');
    input.spellcheck=false;
    choose.onchange=()=>{input.value=choose.value;};
    submit(form,link?'변경 적용':'버튼 추가',()=>{
      let href=input.value.trim();
      if (caption && !caption.value.trim()) return '버튼 문구를 입력해 주세요.';
      if (!href) return '연결 주소를 입력해 주세요.';
      if (/^[a-z0-9-]+$/.test(href)) href='/'+href;
      if (!/^(https:\/\/|tel:|mailto:|#|\/(?!\/))/i.test(href) || /[\s\\]/.test(href)) return '연결 주소를 확인해 주세요.';
      try {new URL(href,location.origin);} catch {return '올바른 주소를 입력해 주세요.';}
      if (link && pages[page()]?.gates[link.dataset.control] && !canGuardLink(href))
        return '인증 후 열 수 있는 페이지나 팝업을 선택해 주세요. 인증을 해제하려면 먼저 인증키 설정에서 사용을 끄세요.';
      manager.close();
      if (link) changeField(link,key,href);
      else insert('button',{text0:caption.value.trim(),href});
    });
  }
  function additions() {
    const list=element('div',null,'choices');
    if (stage()) {
      for (const [type,title] of [['heading','제목'],['paragraph','문구'],['section','섹션']])
        list.append(button('＋ '+title,title+' 추가',()=>insert(type)));
      list.append(button('＋ 버튼','버튼 추가',()=>linkDialog()));
      const pic=imageInput(file=>insert('image',{image:registerImage(file),alt:file.name}));
      pic.hidden=true;
      list.append(button('＋ 사진','사진 추가',()=>pic.click()),pic);
    }
    list.append(button('＋ 새 페이지','새 페이지 만들기',()=>pageForm(),'primary'));
    items.append(list,element('p','문구와 가격은 직접 누르세요. 버튼을 누르면 수정, 삭제, 다음 화면으로 이동을 선택할 수 있습니다.'));
    if (stage()) items.append(element('p','사진 파일을 화면에 끌어 놓을 수 있습니다. 사진이나 버튼을 드래그해 위치를 옮기세요.'));
    items.append(button('목록 · 가격표 항목 추가','목록 및 가격표 관리',()=>openManager('structure')));
  }
  function reorder(group,from,to) {
    const keys=scope('[data-owner-group="'+group+'"]').map(el=>el.dataset.item);
    if (!keys.includes(from) || !keys.includes(to) || from===to) return;
    checkpoint();
    const index=keys.indexOf(to);
    keys.splice(keys.indexOf(from),1);
    keys.splice(index,0,from);
    patch().order[group]=keys;
    manager.close();refresh(from);
  }
  function structure(selected) {
    const removed=scope('[data-control][data-removed]:not([data-item])');
    if (removed.length) {
      items.append(element('div','삭제한 버튼','group line'));
      for (const el of removed) {
        const row=element('div',null,'line deleted');
        const label=el.textContent.trim().replace(/\s+/g,' ').slice(0,60) || el.getAttribute('aria-label') || '버튼';
        row.append(element('strong',label),button('복원','버튼 복원',()=>restoreButton(el.dataset.control)));
        items.append(row);
      }
    }
    const groups=scope('[data-group]');
    if (root.dataset.group) groups.unshift(root);
    for (const group of groups) {
      if (group.closest('[data-removed]') || group.id==='staff-forensics-links') continue;
      const key=group.dataset.group, kind=groupNames[group.dataset.kind];
      const label=group.closest('.price-subcard,.price-section,article,section')?.querySelector('h3,h4,h2')?.textContent;
      const heading=element('div',null,'group line');
      heading.append(element('strong',label?.trim().slice(0,34) || kind),
        button('＋ '+kind+' 추가',kind+' 추가',()=>insert(null,{},key)));
      items.append(heading);
      const members=scope('[data-owner-group="'+key+'"]');
      const visible=members.filter(m=>!m.hasAttribute('data-removed'));
      for (const item of members) {
        const id=item.dataset.item, index=visible.indexOf(item), deleted=index<0;
        const row=element('div',null,'line'+(deleted?' deleted':'')+(id===selected?' selected':''));
        const actions=element('div',null,'actions');
        const caption=item.querySelector('h1,h2,h3,h4,strong,td')?.textContent || item.textContent || item.getAttribute('alt');
        const title=element('strong',caption?.trim().slice(0,58) || kind);
        if (!deleted) {
          title.onclick=()=>{manager.close();item.scrollIntoView({block:'center'});};
          row.draggable=true;
          row.ondragstart=e=>e.dataTransfer.setData('text/plain',key+':'+id);
          row.ondragover=e=>{e.preventDefault();row.classList.add('over');};
          row.ondragleave=()=>row.classList.remove('over');
          row.ondrop=e=>{
            e.preventDefault();row.classList.remove('over');
            const [groupId,from]=e.dataTransfer.getData('text/plain').split(':');
            if (groupId===key) reorder(key,from,id);
          };
          for (const step of [-1,1]) {
            const neighbor=visible[index+step];
            const move=button(step===1?'↓':'↑',step===1?'아래로 이동':'위로 이동',()=>reorder(key,id,neighbor.dataset.item));
            move.disabled=!neighbor;
            actions.append(move);
          }
        }
        if (!item.querySelector('[data-modal-target="contact-menu"]') && item.id!=='staff-forensics-links') {
          actions.append(button(deleted?'복원':'삭제',deleted?'항목 복원':'항목 삭제',()=>{
            if (!deleted && !confirm('이 항목을 삭제할까요? 항목 관리에서 복원할 수 있습니다.')) return;
            checkpoint();
            patch().deleted=deleted?patch().deleted.filter(k=>k!==id):[...patch().deleted,id];
            manager.close();refresh(deleted?id:null);
          },deleted?'':'remove'));
        }
        row.append(title,actions);items.append(row);
      }
    }
    if (!groups.length && !removed.length) items.append(element('p','이 화면에서는 문구 찾기로 편집할 수 있습니다.'));
    items.querySelector('.selected')?.scrollIntoView({block:'center'});
  }
  function find() {
    const query=$('search').value.trim().toLowerCase();
    const all=scope('[data-cne],#site-notice-content');
    if (root===doc.body) all.push(...doc.head.querySelectorAll('[data-cne]'));
    const nodes=new Map(all.map(el=>[el.dataset.cne || 'notice',el]));
    items.replaceChildren();
    for (const key of ['notice',...Object.keys(originals)]) {
      const el=nodes.get(key.split('.')[0]);
      if (!el || el.closest('[data-removed]')) continue;
      const label=titleFor(el,key), value=currentValue(key);
      if (![value,originals[key],label].join(' ').toLowerCase().includes(query)) continue;
      const result=button(value || '(비어 있음)',label,()=>{
        manager.close();
        el.scrollIntoView({block:'center'});
        if (key.endsWith('.href')) linkDialog(el,key);
        else edit(el,key);
      },'result');
      result.prepend(element('small',label));
      items.append(result);
    }
    if (!items.childElementCount) items.append(element('p','일치하는 문구가 없습니다.'));
  }
  function openManager(tab,selected) {
    finish();
    closeGate();
    if (arranging()) selectMode(false);
    if (!manager.open) manager.showModal();
    $('manager-title').textContent=names.get(current);
    for (const b of manager.querySelectorAll('.tabs button')) b.setAttribute('aria-pressed',String(tab===b.id));
    $('search').hidden=tab!=='find';
    $('search').value='';
    items.replaceChildren();
    if (tab==='insert') additions();
    if (tab==='structure') structure(selected);
    if (tab==='pageSettings') pageSettings();
    if (tab==='find') {find();$('search').focus();}
  }



  const selected=new Map();
  const arranging=()=>!$('align-tools').hidden;
  const groupOf=id=>pages[page()]?.arrangements.find(group=>group.items.includes(id));
  function selectMode(enable) {
    finish();
    closeGate();unmark();
    for (const el of selected.values()) el.classList.remove('cn-picked');
    selected.clear();
    $('align-tools').hidden=!enable;
    $('arrange').setAttribute('aria-pressed',String(enable));
    doc?.body.classList.toggle('cn-picking',enable);
    selectionStatus();
  }
  function selectionStatus() {
    $('selection-count').textContent=selected.size ? selected.size+'개 선택' : '정렬할 항목을 차례로 누르세요';
    $('align-apply').disabled=selected.size<2;
    $('ungroup').hidden=![...selected.keys()].some(groupOf);
    $('alignment').hidden=$('direction').value!=='column';
  }
  function chooseBlock(el) {
    const node=el.closest('a[data-pos],button[data-pos]') || el.closest('[data-pos]');
    if (!node || !root.contains(node) || node.matches('table,nav,ul') ||
        node.parentElement.closest('a,button,form,table,ul,ol') || node.querySelector('form,[data-modal-target="contact-menu"]'))
      return message('제목, 문구, 사진, 카드 또는 버튼을 눌러 선택하세요.');
    const id=node.dataset.pos;
    if (selected.delete(id)) {
      node.classList.remove('cn-picked');
    } else {
      if (selected.size>=40) return message('한 묶음은 40개까지 정렬할 수 있습니다.');
      if ([...selected.values()].some(p=>p.contains(node) || node.contains(p)))
        return message('큰 항목과 그 안의 내용은 따로 선택해 주세요.');
      selected.set(id,node);
      node.classList.add('cn-picked');
      if (selected.size===1 && groupOf(id)) {
        const group=groupOf(id);
        $('gap').value=group.gap;
        $('direction').value=group.direction;
        $('alignment').value=group.align;
      }
    }
    selectionStatus();
    if (selected.size>=2) {
      const first=selected.values().next().value.getBoundingClientRect();
      const left=$('alignment').value==='left', right=$('alignment').value==='right';
      const x=left?first.left:right?first.right:first.left+first.width/2;
      const y=first.top+first.height/2;
      showGuides({x,y,label:$('direction').value==='row'?'가로 균등':'세로 정렬',matches:[]},
        {clientX:first.left,clientY:first.top});
      $('guide-x').hidden=$('direction').value==='row';
      $('guide-y').hidden=$('direction').value!=='row';
    } else unmark();
  }
  function arrangeBlocks(remove) {
    const ids=[...selected.keys()];
    const gap=Number($('gap').value);
    if (!Number.isInteger(gap) || gap<0 || gap>96) return message('간격은 0~96px 사이로 입력해 주세요.',true);
    checkpoint();
    const data=patch();
    data.arrangements=data.arrangements.filter(group=>!group.items.some(id=>selected.has(id)));
    if (!remove) {
      data.arrangements.push({items:ids,direction:$('direction').value,align:$('alignment').value,gap});
      for (const id of ids) {delete data.offsets[id];delete data.align[id];}
    }
    selectMode(false);
    refresh(ids[0]);
  }
  $('arrange').onclick=()=>selectMode(!arranging());
  $('align-end').onclick=()=>selectMode(false);
  $('align-apply').onclick=()=>arrangeBlocks(false);
  $('ungroup').onclick=()=>arrangeBlocks(true);
  $('direction').onchange=$('alignment').onchange=()=>{
    selectionStatus();
    if (selected.size>=2) {
      const first=selected.values().next().value;
      const rect=first.getBoundingClientRect();
      $('guide-x').style.left=px($('alignment').value==='left'?rect.left:$('alignment').value==='right'?rect.right:rect.left+rect.width/2);
      $('guide-x').hidden=$('direction').value==='row';
      $('guide-y').hidden=$('direction').value!=='row';
      $('guide-label').textContent=$('direction').value==='row'?'가로 균등':'세로 정렬';
    }
  };

  // The guide and the drop use the same content box and insertion point.
  // Only percentages are saved so alignment follows the mobile layout.
  const px=n=>Math.round(n)+'px';
  function drawRect(el,rect) {
    el.style.left=px(rect.left);el.style.top=px(rect.top);
    el.style.width=px(rect.width);el.style.height=px(rect.height);
  }
  function showGuides({x,y,box,matches,label},event) {
    $('guides').hidden=false;
    $('guide-x').hidden=$('guide-y').hidden=false;
    $('guide-x').style.left=px(x);
    $('guide-y').style.top=px(y);
    $('guide-box').hidden=!box;
    if (box) drawRect($('guide-box'),box);
    $('matches').replaceChildren(...matches.map(rect=>{
      const marker=element('i');drawRect(marker,rect);return marker;
    }));
    $('guide-label').textContent=label;
    $('guide-label').style.left=px(Math.max(4,Math.min(frame.clientWidth-168,event.clientX+14)));
    $('guide-label').style.top=px(Math.max(4,Math.min(frame.clientHeight-38,event.clientY-36)));
  }
  function geometry(event) {
    const source=dragging;
    let target=area(event);
    const peers=[];
    const sibling=source?.dataset.ownerGroup && source?.parentElement?.dataset.kind!=='section';
    const candidates=sibling ? scope('[data-owner-group="'+source.dataset.ownerGroup+'"]') : scope('[data-pos]');
    let near=12;
    for (const node of candidates) {
      if (node===source || node.contains(source) || source?.contains(node) || node.closest('[hidden],[data-removed]')) continue;
      const rect=node.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom<0 || rect.top>frame.clientHeight) continue;
      peers.push(rect);
      const dy=Math.min(Math.abs(event.clientY-rect.top),Math.abs(event.clientY-rect.bottom));
      if (dy<near && event.clientX>=rect.left && event.clientX<=rect.right &&
          !node.parentElement.closest('a,button,form,ul,ol,table') && (!target || target.contains(node))) {
        near=dy;target=node;
      }
    }
    const relative=target?.dataset.pos?dropInfo(event,target):null;
    const container=target?.parentElement || stage() || root;
    const bounds=container.getBoundingClientRect(), style=doc.defaultView.getComputedStyle(container);
    const start=bounds.left+(parseFloat(style.paddingLeft)||0)+(parseFloat(style.borderLeftWidth)||0);
    const end=bounds.right-(parseFloat(style.paddingRight)||0)-(parseFloat(style.borderRightWidth)||0);
    const width=Math.max(1,end-start);
    const rect=target?.getBoundingClientRect();
    const src=source?.getBoundingClientRect();
    const sameGroup=!!(sibling && target?.dataset.ownerGroup===source.dataset.ownerGroup);
    const after=rect && event.clientY>rect.top+rect.height/2;
    const y=rect ? (after?rect.bottom:rect.top) : event.clientY;
    const image=!source || source.tagName==='IMG';
    const w=image ? width*(pages[page()]?.widths[source?.dataset.pos] || 70)/100 : Math.min(width,src?.width || width);
    const h=Math.min(220,src?.height || 96);
    const middle=start+width/2;
    let align=event.clientX<start+width/3?'left':event.clientX>end-width/3?'right':'center';
    let x=align==='left'?start:align==='right'?end:middle;
    let left=align==='left'?start:align==='right'?end-w:middle-w/2;
    let label={left:'왼쪽',center:'가운데',right:'오른쪽'}[align], offset;
    if (sameGroup) {
      left=rect.left;x=rect.left+rect.width/2;label='순서 변경';
    } else if ((image || source?.matches('a,button,figure')) && width>1 && Math.abs(x-event.clientX)>10) {
      let distance=9;
      for (const peer of peers) {
        for (const factor of [0,0.5,1]) {
          const line=peer.left+peer.width*factor;
          const proposed=line-w*factor;
          const delta=Math.abs(event.clientX-line);
          if (delta>=distance || proposed<start-1 || proposed+w>end+1) continue;
          distance=delta;x=line;left=Math.max(start,proposed);
          align=factor===0?'left':factor===1?'right':'center';
          offset=Number((100*(left-start)/width).toFixed(3));
          label='주변 항목 맞춤';
        }
      }
    }
    const matches=peers.filter(r=>[r.left,r.right,r.left+r.width/2].some(v=>Math.abs(v-x)<2)
      || [r.top,r.bottom].some(v=>Math.abs(v-y)<2)).slice(0,28);
    const box=sameGroup ? rect : {left,width:w,top:after?y:y-h,height:h};
    return {target,relative,align,offset,x,y,box,matches,label:label+(rect?(after?' · 아래':' · 위'):'')};
  }
  function snap(id,plan) {
    patch().align[id]=plan.align;
    if (plan.offset!==undefined && plan.offset<=95) patch().offsets[id]=plan.offset;
    else delete patch().offsets[id];
  }


  let dropTarget;
  function unmark() {
    dropTarget?.classList.remove('cn-before','cn-after');
    dropTarget=null;
    $('guides').hidden=true;
  }
  function area(event) {
    const el=event.target;
    if (root!==doc.body && !root.contains(el)) return;
    if (dragging?.dataset.ownerGroup) {
      const peer=el.closest('[data-owner-group="'+dragging.dataset.ownerGroup+'"]');
      if (peer && peer!==dragging && dragging.parentElement?.dataset.kind!=='section') return peer;
      if (!dragging.dataset.pos) return;
    }
    let block=el.closest('[data-pos]');
    const parent=el.closest('a,button,table,ul');
    if (parent?.dataset.pos) block=parent;
    if (!block || block===dragging || block.contains(dragging) || dragging?.contains(block)) return;
    return block;
  }
  function dropInfo(event,node) {
    const rect=node.getBoundingClientRect();
    return {target:node.dataset.pos,after:event.clientY>rect.top+rect.height/2};
  }
  function fileDrag(event) {
    return Array.from(event.dataTransfer?.types || []).includes('Files');
  }
  function dragOver(event) {
    if (!dragging && !fileDrag(event)) return;
    event.preventDefault();
    const plan=geometry(event), target=plan.target;
    unmark();
    showGuides(plan,event);
    if (target) {
      dropTarget=target;
      target.classList.add(dropInfo(event,target).after?'cn-after':'cn-before');
    }
    event.dataTransfer.dropEffect=dragging?'move':'copy';
    const scroller=root===doc.body?doc.documentElement:root.parentElement;
    const rect=root===doc.body?{top:0,bottom:frame.clientHeight}:scroller.getBoundingClientRect();
    if (event.clientY<rect.top+30) scroller.scrollTop-=14;
    if (event.clientY>rect.bottom-30) scroller.scrollTop+=14;
  }
  function drop(event) {
    event.preventDefault();
    unmark();
    const plan=geometry(event), {target,relative}=plan, source=dragging;
    dragging=null;
    if (busy) return;
    const incoming=Array.from(event.dataTransfer.files || []);

    if (incoming.length) {
      if (!stage() || !incoming.every(validImage)) return message('사진은 JPG, PNG, WebP 형식으로 장당 8MB까지 추가할 수 있습니다.',true);
      finish();checkpoint();
      let id, place=relative;
      for (const file of incoming) {
        id=addItem(stage().dataset.group,'image',{image:registerImage(file),alt:file.name},place);
        snap(id,plan);
        place={target:id,after:true};
      }
      return refresh(id);
    }
    if (!source) return;
    const group=groupOf(source.dataset.pos);
    if (group && target && group.items.includes(target.dataset.pos)) {
      checkpoint();
      const from=group.items.indexOf(source.dataset.pos), to=group.items.indexOf(target.dataset.pos);
      group.items.splice(from,1);
      group.items.splice(to,0,source.dataset.pos);
      return refresh(source.dataset.pos);
    }
    if (group) return message('묶음 밖으로 옮기려면 정렬에서 묶음을 풀어 주세요.');
    if (source.dataset.ownerGroup && source.dataset.ownerGroup===target?.dataset.ownerGroup &&
        source.parentElement.dataset.kind!=='section')
      return reorder(source.dataset.ownerGroup,source.dataset.item,target.dataset.item);
    const id=source.dataset.pos;
    if (!id) return;
    const alignable=source.matches('img,a,button,figure');
    if (!alignable && !relative) return;
    checkpoint();
    if (relative) patch().moves.push({item:id,...relative});
    if (alignable) snap(id,plan);
    refresh(id);
  }
  function bindDocument() {
    let press, handled;
    // A short press on a draggable card must edit its exact child even when
    // WebKit suppresses the subsequent click. Keyboard clicks still work.
    doc.addEventListener('click',event=>{
      const last=handled;
      handled=null;
      if (last && event.detail>0 && last===hit(event)?.closest('[data-control]')) {
        event.preventDefault();
        return;
      }
      handleClick(event);
    },true);
    doc.addEventListener('submit',e=>e.preventDefault(),true);
    doc.addEventListener('keydown',shortcut);

    doc.addEventListener('scroll',()=>{position();},true);
    doc.addEventListener('pointerdown',event=>{
      const el=hit(event);
      press=handled=null;
      if (!el || el.closest('cn-edit')) return;
      finish();
      const control=el.closest('[data-control]');
      if (control && !busy && !gateView && !arranging() && event.button===0 && event.isPrimary!==false)
        press={control,x:event.clientX,y:event.clientY,id:event.pointerId};
    },true);
    doc.addEventListener('pointercancel',()=>press=null,true);
    doc.addEventListener('pointerup',event=>{
      const down=press;
      press=null;
      if (!down || busy || dragging || down.id!==event.pointerId ||
          Math.hypot(event.clientX-down.x,event.clientY-down.y)>6 ||
          down.control!==hit(event)?.closest('[data-control]')) return;
      handled=down.control;
      handleClick(event);
    },true);
    doc.addEventListener('contextmenu',event=>{
      if (event.target.closest(controls)) event.preventDefault();
    });
    doc.addEventListener('dragstart',event=>{
      press=null;
      if (active || busy || arranging()) {event.preventDefault();return;}

      dragging=event.target.closest('[data-item],[data-pos]');
      if (!dragging) {event.preventDefault();return;}
      event.dataTransfer.effectAllowed='move';
      event.dataTransfer.setData('text/plain',dragging.dataset.pos || dragging.dataset.item);
    });
    doc.addEventListener('dragover',dragOver);
    doc.addEventListener('drop',drop);
    doc.addEventListener('dragend',()=>{unmark();dragging=null;});
    doc.addEventListener('dragleave',event=>{if (!event.relatedTarget) unmark();});
  }
  function shortcut(event) {
    if (['Enter',' '].includes(event.key) && !event.isComposing && event.target.matches?.('a[data-destination],[data-control][role=button]')) {
      event.preventDefault();
      event.target.click();
      return;
    }
    if (event.key==='Enter' && !event.isComposing && event.target.matches?.('[data-test-key]')) {
      event.preventDefault();
      const form=event.target.form;
      if (busy || !form) return;
      finish();
      if (gateView) {
        const {box,gate,next}=gateView;
        checkLogin(box,'/try-access',{gate},()=>{closeGate();next.run();});
      } else loginAction(form.querySelector('button[type=submit]'))?.run();
      return;
    }
    if (event.key==='Escape' && gateView) {
      event.preventDefault();
      if (active) finish(false); else closeGate();
      return;
    }
    if (event.key==='Escape') {dragging=null;unmark();}
    if (event.key==='Escape' && arranging()) {event.preventDefault();selectMode(false);return;}
    if (event.isComposing || event.keyCode===229) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==='s') {
      event.preventDefault();
      if (manager.open) return;
      finish();
      $('save').click();
    } else if (active && event.key==='Escape') {
      event.preventDefault();finish(false);
    } else if (active && event.target===active.inline && (event.key==='Tab' || (event.key==='Enter' && !event.shiftKey))) {
      event.preventDefault();finish();
    } else if (!manager.open && event.key==='Escape' && current?.includes('/')) {
      event.preventDefault();go(page());
    }
  }
  window.addEventListener('resize',position);
  window.visualViewport?.addEventListener('resize',position);
  window.visualViewport?.addEventListener('scroll',position);
  document.addEventListener('keydown',shortcut);

  $('home').onclick=()=>go('index');
  $('add').onclick=()=>openManager('insert');
  $('manage').onclick=()=>openManager('structure');
  $('dismiss').onclick=()=>manager.close();
  for (const tab of manager.querySelectorAll('.tabs button')) tab.onclick=()=>openManager(tab.id);
  $('search').oninput=find;
  selector.onchange=()=>{
    const next=selector.value;
    selector.value=current;
    go(next);
  };
  $('back').onclick=()=>task(async()=>{
    finish();
    if (gateView) return closeGate();
    const previous=trail.at(-1);
    await load(previous.id,false,previous.scroll);
    trail.pop();
  });
  $('undo').onclick=()=>task(async()=>{
    if (active?.dirty) {finish(false);return;}
    finish();
    const previous=history.pop();
    ({pages,notice}=JSON.parse(previous.state));
    updateScreens();
    for (let i=trail.length-1;i>=0;i--) if (!names.has(trail[i].id)) trail.splice(i,1);
    await load(previous.current,true,previous.scroll);
  });
  $('save').onclick = () => task(async () => {
    finish();
    const payload = new FormData();
    const changes = {pages,revision};
    if (notice !== previousNotice) Object.assign(changes,{notice,previousNotice});
    payload.append('changes',JSON.stringify(changes));
    const images = new Set(Object.values(pages).flatMap(p => Object.entries(p.values)
      .filter(([k])=>k.endsWith('.image')).map(([,v])=>v)));
    for (const [path,{file}] of files) if (images.has(path)) payload.append('files',file,path.split('/').at(-1));
    const result = await request('',{method:'POST',body:payload});
    revision = result.revision;
    previousNotice = notice;
    history.length = 0;
    base = snapshot();
    for (const {url} of files.values()) URL.revokeObjectURL(url);
    files.clear();
    message('변경사항을 홈페이지에 저장했습니다.');
    await load(current,true);
  });
  window.addEventListener('beforeunload',event => {
    if (base && changed()) {event.preventDefault();event.returnValue='';}
  });
  function start() {
    task(async()=>{
      retry.hidden=true;
      loading.querySelector('span').textContent='홈페이지를 불러오는 중…';
      try {
        const data=await request('/start');
        pages=Object.fromEntries(Object.entries(data.pages).map(([name,p])=>[name,{...blank(),...p}]));
        revision=data.revision;
        previousNotice=notice=data.notice;
        styles=data.styles;
        previewCache.set('index',{body:JSON.stringify(pages.index || {}),pending:Promise.resolve(data.home)});
        updateScreens();
        base=snapshot();
        await load('index');
        loading.hidden=true;
      } catch (err) {
        loading.querySelector('span').textContent=err.message;
        retry.hidden=false;
      }
    });
  }
  retry.onclick=start;
  start();
})();

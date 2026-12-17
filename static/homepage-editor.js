(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const frame = $('site'), selector = $('screen'), editor = $('editor'), pencil = $('pencil');
  const manager = $('manager'), items = $('items');
  const routes = JSON.parse($('routes').textContent);
  const names = new Map(Array.from(selector.options, o => [o.value, o.textContent]));
  const panels = '[data-modal-panel],[data-recruit-modal-panel]';
  const controls = 'button,a,summary,[data-modal-target],[data-recruit-modal-target],[role=button]';
  const afterLogin = {
    'staff-auth-form':'staff-home','partner-auth-form':'partner-home','catalog-auth-form':'catalog-home',
    'recruit-admin-auth-form':'contact-admin-control','staff-forensics-auth-form':'staff-forensics-resources'
  };
  const files = new Map(), history = [], trail = [];
  const blank = () => ({values:{}, order:{}, added:{}, deleted:[], types:{}, align:{}, offsets:{}, arrangements:[], widths:{}, moves:[], aliases:[]});
  let revision, pages={}, notice, previousNotice, base, current, doc, originals, root;
  let busy = false, active, timer, hover, dragging, touchTimer, suppressClick=0;
  const uid = () => crypto.randomUUID().replace(/-/g,'').slice(0,16);
  const page = () => current?.split('/')[0];
  const patch = () => pages[page()] ??= blank();
  const snapshot = () => JSON.stringify({pages, notice});
  const changed = () => base !== undefined && (snapshot() !== base || !!active?.dirty);
  const scope = sel => [...root.querySelectorAll(sel)].filter(node => root !== doc.body || !node.closest(panels));
  const stage = () => root.matches('[data-kind=section]') ? root : scope('[data-kind=section]')[0];
  const slug = key => pages[key]?.slug || routes.builtins[key];
  const getScroll = () => ({y:doc?.documentElement.scrollTop || 0, popup:root?.parentElement?.scrollTop || 0});
  const currentValue = key => key === 'notice' ? notice : pages[page()]?.values[key] ?? originals[key];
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
    $('state').textContent = busy ? '처리 중…' : dirty ? '저장 전' : '편집 중';
    $('state').classList.toggle('dirty', dirty);
    $('save').disabled = busy || !dirty;
    $('undo').disabled = busy || (!history.length && !active?.dirty);
    $('back').disabled = busy || !trail.length;
    selector.disabled = $('arrange').disabled = $('home').disabled = $('add').disabled = $('manage').disabled = busy || !current;
    document.body.classList.toggle('busy', busy);
  }
  function checkpoint() {
    history.push({current, state:snapshot(), scroll:getScroll()});
    if (history.length > 40) history.shift();
  }
  async function request(path, options={}) {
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
    finally { busy = false; status(); }
  }
  const css = [
    '[data-removed]{display:none!important}',
    '.cn-picking [data-pos]:hover{outline:2px dashed #e42879!important;outline-offset:2px;cursor:crosshair!important}',
    '.cn-picked{outline:2px solid #245ee8!important;outline-offset:2px;background-color:#2563eb0f!important}',
    '[data-cne]:not(a,button,[aria-hidden=true]):hover,#site-notice-content:hover{outline:1px dashed #527fee;outline-offset:3px;cursor:text}',
    'a [data-cne]:hover,button [data-cne]:hover,[data-modal-target]:hover{cursor:pointer!important}',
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

  async function load(id, refresh=false, scroll, focusItem) {
    if (!names.has(id)) return;
    if (arranging()) selectMode(false);
    hidePencil();
    const [key,panel] = id.split('/');
    const position = scroll || (id === current ? getScroll() : {y:0,popup:0});
    if (!doc || key !== page() || refresh) {
      const result = await request('/preview/' + key, {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(pages[key] || {})
      });
      originals = result.fields;
      const source = new DOMParser().parseFromString(result.html,'text/html');
      for (const img of source.images) {
        const file = files.get(img.getAttribute('src'));
        if (file) img.src = file.url;
        img.loading = 'lazy';
      }
      if (key === 'staff_forensics_links') source.body.firstElementChild.classList.add('cn-links');
      source.head.append(element('style',css));
      await new Promise(resolve => {
        frame.onload = resolve;
        frame.srcdoc = '<!doctype html>' + source.documentElement.outerHTML;
      });
      doc = frame.contentDocument;
      bindDocument();
      const bike = doc.querySelector('.bike-filter');
      if (bike) bike.hidden = false;
      const tab = doc.querySelector('.platform-tab.active') || doc.querySelector('.platform-tab,.bike-filter [data-screen]');
      if (tab) selectPlatform(tab);
      doc.querySelectorAll('input,textarea').forEach(input=>{input.readOnly=true;input.autocomplete='off';});
      for (const el of doc.querySelectorAll('#homepage-edit-menu,#ledger-key-menu,#partner-delete')) el.hidden = false;
      doc.getElementById('ledger-key-menu')?.parentElement.classList.add('with-ledger-keys');
      const links = doc.getElementById('staff-forensics-links');
      if (links) links.append(button('다운로드 목록 열기 →','포렌식 다운로드 목록',()=>go('staff_forensics_links'),'staff-resource-card'));
      const announcement = doc.getElementById('site-notice-content');
      if (announcement) announcement.textContent = notice;
      for (const el of doc.querySelectorAll('[data-pos],[data-item]')) el.draggable = true;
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
      const target = doc.querySelector('[data-item="'+focusItem+'"],[data-pos="'+focusItem+'"]');
      if (target) {
        target.scrollIntoView({block:'center'});
        target.classList.add('cn-selected');
        setTimeout(()=>target.classList.remove('cn-selected'),1200);
      }
    }
  }
  function go(id) {
    if (busy || !names.has(id) || id === current) return;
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
    const link = el.closest('[data-modal-target],[data-recruit-modal-target],a[href]');
    if (!link) return;
    const target = link.dataset.modalTarget || link.dataset.recruitModalTarget;
    if (target) return page() + '/' + target;
    const href = link.getAttribute('href');
    if (href.startsWith('#')) return page() + '/' + href.slice(1);
    const url = new URL(href,location.origin);
    if (url.origin !== location.origin) return;
    if (url.pathname === '/staff/store-materials') return 'store_materials';
    if (url.searchParams.get('staff') === 'resources') return 'index/staff-resources';
    const path = url.pathname.slice(1);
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

  function hidePencil() {
    pencil.hidden = true;
    hover = null;
  }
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
  function clicked(event) {
    const el = event.target.closest('[data-cne],#site-notice-content');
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
  function showPencil(event) {
    if (arranging() || busy || active || dragging || event.pointerType==='touch') return;
    const link = event.target.closest(controls);
    let el = event.target.closest('[data-cne]');
    if (link && (!el || el===link || !link.contains(el))) {
      el=link.querySelector('strong[data-cne],h3[data-cne]') || link.querySelector('[data-cne]') || link;
    }
    if (hover && link?.contains(hover.el) && event.target===link) return;
    if (!link || !el || !pick(el) || !link.contains(el)) return hidePencil();
    hover = {el,key:pick(el)};
    const rect = link.getBoundingClientRect(), offset = frame.getBoundingClientRect();
    pencil.style.left = Math.max(2,Math.min(innerWidth-34,offset.left+rect.right-14))+'px';
    pencil.style.top = Math.max(offset.top+1,offset.top+rect.top-10)+'px';
    pencil.hidden = false;
  }
  function handleClick(event) {
    const el = event.target;
    if (el.closest('cn-edit')) return;
    if (arranging()) {event.preventDefault();chooseBlock(el);return;}
    if (el.closest('summary') && !event.altKey) {finish();return;}
    event.preventDefault();
    if (busy || Date.now()<suppressClick) return;
    finish();
    hidePencil();
    const target = clicked(event);
    if (event.altKey && target) return edit(target.el,target.key);
    if (el.closest('[data-modal-close],[data-recruit-modal-close]')) return go(page());
    if (el.closest('#staff-forensics-links')) return go('staff_forensics_links');
    const tab = el.closest('.platform-tab,[data-screen]');
    if (tab) return selectPlatform(tab);
    const id = destination(el);
    if (names.has(id)) return go(id);
    const href = el.closest('a')?.getAttribute('href');
    if (href?.startsWith('#') && doc.getElementById(href.slice(1))) {
      doc.getElementById(href.slice(1)).scrollIntoView({block:'start'});
      return;
    }
    if (target) edit(target.el,target.key);
  }
  function position() {
    if (!active) return;
    const {el,inline} = active;
    const rect = (inline || el).getBoundingClientRect(), frameBox = frame.getBoundingClientRect();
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
    else if (originals[key]===value) delete patch().values[key];
    else patch().values[key]=value;
  }
  function finish(commit=true) {
    if (!active) return;
    const a=active;
    const {el,key,inline,input,original,old,attr}=a;
    let value=inline ? (inline.innerText ?? inline.textContent) : input ? input.value : old;
    if (!commit || !a.dirty) value=old;
    if (a.required && !value.trim()) value=old || original;
    if (value.length>20000) {message('문구는 20,000자까지 입력할 수 있습니다.',true);value=old;}
    if (value!==old) {checkpoint();write(key,value);}
    if (inline) {
      const node=doc.createTextNode(value || '\u200b');
      inline.replaceWith(node);
      if (value.includes('\n')) el.style.whiteSpace='pre-line';
      for (const parent of a.dragParents) parent.draggable=true;
    } else if (attr.startsWith('text')) {
      const node=textNodes(el)[Number(attr.slice(4))];
      if (node) node.data=node.data.replace(/\S[\s\S]*\S|\S/,()=>value || '\u200b');
    } else if (key==='notice') el.textContent=value;
    else if (!['image','href'].includes(attr)) el.setAttribute(attr,value);
    el.classList.remove('cn-selected');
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
    if (key.endsWith('.href')) return linkDialog(el,key);
    finish();
    hidePencil();
    if (manager.open) manager.close();
    const old=currentValue(key), original=key==='notice'?previousNotice:originals[key];
    const attr=key.split('.')[1] || 'notice';
    const isText=attr.startsWith('text');
    const required=isText && el.matches('[data-modal-target="contact-menu"],[data-modal-target="contact-admin-auth"],#recruit-admin-confirm,#homepage-edit-menu');
    const a=active={key,attr,el,old,original,required,dirty:false,dragParents:[]};
    const visible=!el.closest('head,[hidden],[data-removed]') && root.contains(el);
    const target=isText && textNodes(el)[Number(attr.slice(4))];
    const inline=visible && target && !el.closest(controls+',select,textarea,option');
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
      el.classList.add('cn-selected');
      const label=element('label',titleFor(el,key));
      editor.append(label);
      if (attr==='image') {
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
        label.append(input);
        input.focus({preventScroll:true});
        input.select();
      }
    }
    actions.append(button('완료','수정 완료',()=>finish(),'primary'),button('취소','수정 취소',()=>finish(false)));
    if (old!==original) actions.append(button('기본값','기본값 복원',()=>{finish(false);changeField(el,key,original);}));
    if (old && !required) actions.append(button('삭제','선택한 내용 지우기',()=>{finish(false);changeField(el,key,'');},'remove'));
    const item=el.closest('[data-item]');
    if (item) actions.append(button('항목','항목 추가 및 순서 변경',()=>openManager('structure',item.dataset.item)));
    const link=el.closest('a,button');
    const hrefKey=link?.dataset.cne+'.href';
    if (Object.hasOwn(originals,hrefKey)) {
      actions.append(button('링크','연결 주소 편집',()=>linkDialog(link,hrefKey)));
    }
    const block=el.closest('[data-pos]');
    if (block) actions.append(button('배치','정렬과 크기',()=>layoutEditor(block)));
    if (attr==='image') layoutEditor(el);
    editor.append(actions);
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
    items.append(list,element('p','문구와 가격은 화면에서 바로 누르세요. 버튼은 연필을 누르거나 길게 눌러 수정할 수 있습니다.'));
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
    if (!groups.length) items.append(element('p','이 화면에서는 문구 찾기로 편집할 수 있습니다.'));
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
    finish();hidePencil();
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
    finish();hidePencil();unmark();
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
    doc.addEventListener('click',handleClick,true);
    doc.addEventListener('submit',e=>e.preventDefault(),true);
    doc.addEventListener('keydown',shortcut);
    doc.addEventListener('pointerover',showPencil);
    doc.addEventListener('scroll',()=>{hidePencil();position();},true);
    doc.addEventListener('pointerdown',event=>{
      if (event.target.closest('cn-edit')) return;
      finish();
      if (arranging()) return;
      if (event.pointerType!=='touch') return;
      const node=clicked(event);
      if (!node || !node.el.closest(controls)) return;
      clearTimeout(touchTimer);
      touchTimer=setTimeout(()=>{
        suppressClick=Date.now()+800;
        edit(node.el,node.key);
      },480);
    },true);
    for (const event of ['pointerup','pointermove','pointercancel','dragstart'])
      doc.addEventListener(event,()=>clearTimeout(touchTimer));
    doc.addEventListener('contextmenu',event=>{
      if (event.target.closest(controls)) event.preventDefault();
    });
    doc.addEventListener('dragstart',event=>{
      if (active || busy || arranging()) {event.preventDefault();return;}
      hidePencil();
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
  pencil.onclick=()=>{if (hover) edit(hover.el,hover.key);};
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
  task(async () => {
    const data = await request('');
    pages = Object.fromEntries(Object.entries(data.pages).map(([name,p])=>[name,{...blank(),...p}]));
    revision = data.revision;
    previousNotice = notice = data.notice;
    updateScreens();
    base = snapshot();
    await load('index');
  });
})();

(() => {
  'use strict';
  const panel = document.getElementById('key-catalog');
  const dialog = panel.closest('.home-modal-dialog');
  const get = name => document.getElementById('catalog-' + name);
  const table = get('table');
  const search = get('search');
  const editor = get('editor');
  const tabs = [...get('tabs').querySelectorAll('button')];
  const ruleList = get('rules');
  const norm = text => text.normalize('NFC').toLowerCase().replace(/\s+/g, '');
  let records = [];
  let category = '전체';
  let editing = null;
  let session;
  let scrollTop = 0;

  function node(parent, tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    parent.append(el);
    return el;
  }

  function message(text, error = false) {
    get('message').textContent = text;
    get('message').dataset.error = String(error);
  }

  function saving(busy) {
    for (const control of editor.elements) control.disabled = busy;
  }

  function clear() {
    session?.abort();
    records = [];
    category = '전체';
    editing = null;
    search.value = '';
    saving(false);
    ruleList.replaceChildren();
    editor.reset();
    editor.hidden = true;
    get('view').hidden = false;
    get('empty').hidden = get('reload').hidden = true;
    get('count').textContent = '';
    table.querySelectorAll('tbody').forEach(group => group.remove());
    for (const tab of tabs) {
      tab.querySelector('small').textContent = '';
      tab.setAttribute('aria-pressed', String(tab.dataset.category === category));
    }
    message('');
  }

  async function request(path, options = {}) {
    const signal = session.signal;
    const res = await fetch('/api/key-catalog' + path, {cache: 'no-store', signal, ...options});
    if (signal.aborted) return null;
    if (res.status === 401 || res.status === 403) {
      clear();
      message('권한이 없습니다', true);
      return null;
    }
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 409) get('reload').hidden = false;
      throw new Error(typeof data.detail === 'string' ? data.detail : '입력 내용을 확인해 주세요.');
    }
    return signal.aborted ? null : data;
  }

  async function load() {
    clear();
    session = new AbortController();
    const active = session;
    message('불러오는 중…');
    try {
      const data = await request('');
      if (!data) return;
      records = data.products;
      message('');
      render();
    } catch (error) {
      if (active.signal.aborted) return;
      message('목록을 불러오지 못했습니다.', true);
      get('reload').hidden = false;
    }
  }

  function render() {
    const needle = norm(search.value);
    const groups = document.createDocumentFragment();
    let count = 0;
    for (const tab of tabs) {
      const key = tab.dataset.category;
      tab.setAttribute('aria-pressed', String(category === key));
      tab.querySelector('small').textContent = records.filter(({product}) => key === '전체' || product.category === key).length;
    }
    for (const record of records) {
      const p = record.product;
      if (category !== '전체' && p.category !== category) continue;
      const matches = p.rules.map((rule,index) => ({rule,index})).filter(({rule}) =>
        norm([p.name,p.category,rule.feature,rule.key,rule.platform].join(' ')).includes(needle));
      if (!matches.length) continue;
      count++;
      const group = node(groups, 'tbody');
      for (const [position,{rule,index}] of matches.entries()) {
        const row = node(group, 'tr');
        if (position === 0) {
          const cell = node(row, 'th');
          cell.scope = 'rowgroup';
          cell.rowSpan = matches.length;
          const button = node(cell, 'button');
          button.type = 'button';
          button.setAttribute('aria-label', p.name + ' 수정');
          node(button, 'strong', p.name);
          node(button, 'span', '수정');
        }
        node(row, 'td', rule.feature || '—');
        node(row, 'td', rule.key, 'catalog-key');
        node(row, 'td', rule.platform, 'catalog-platform');
        row.addEventListener('click', event => {
          if (window.getSelection()?.type === 'Range' && !event.target.closest('button')) return;
          edit(record, index);
        });
      }
    }
    table.querySelectorAll('tbody').forEach(group => group.remove());
    table.append(groups);
    get('count').textContent = '제품 ' + count + '개';
    get('scroll').hidden = count === 0;
    get('empty').hidden = count !== 0;
    get('scroll').scrollTop = 0;
  }

  function field(row, title, key, value, max) {
    const label = node(row, 'label', title);
    const input = node(label, key === 'key' ? 'textarea' : 'input');
    input.name = key;
    input.value = value;
    if (key === 'key') {
      input.rows = 1;
      label.className = 'catalog-format';
      label.dataset.value = value;
      input.addEventListener('input', () => { label.dataset.value = input.value; });
    }
    input.required = key !== 'feature';
    input.maxLength = max;
    input.autocomplete = 'off';
    return input;
  }

  function appendRule(rule = {feature:'',key:'',platform:''}) {
    const row = node(ruleList,'div',null,'catalog-rule');
    const feature = field(row,'기능 · 버전','feature',rule.feature,240);
    field(row,'인증키 형식','key',rule.key,512);
    field(row,'적용 플랫폼','platform',rule.platform,120);
    const remove = node(row,'button','행 빼기');
    remove.type = 'button';
    remove.onclick = () => {
      if (ruleList.childElementCount > 1) row.remove();
      else message('인증키 형식이 한 개 이상 필요합니다.', true);
    };
    return feature;
  }

  function edit(record, index) {
    editing = record;
    scrollTop = get('scroll').scrollTop;
    message('');
    editor.elements.productName.value = record.product.name;
    editor.elements.category.value = record.product.category;
    ruleList.replaceChildren();
    record.product.rules.forEach(appendRule);
    get('view').hidden = true;
    editor.hidden = false;
    dialog.scrollTop = 0;
    ruleList.children[index].querySelector('input').focus();
  }

  function showList() {
    editing = null;
    editor.hidden = true;
    ruleList.replaceChildren();
    get('view').hidden = false;
    dialog.scrollTop = 0;
    get('scroll').scrollTop = scrollTop;
    message('');
  }

  editor.addEventListener('submit', async event => {
    event.preventDefault();
    if (!editing || get('save').disabled) return;
    const rules = [...ruleList.children].map(row => Object.fromEntries(
      [...row.querySelectorAll('input,textarea')].map(input => [input.name, input.value.trim()])));
    const body = {revision:editing.revision, category:editor.elements.category.value,
                  name:editor.elements.productName.value.trim(), rules};
    const active = session;
    saving(true);
    message('저장 중…');
    try {
      const updated = await request('/' + editing.id, {
        method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
      });
      if (!updated) return;
      records[records.indexOf(editing)] = updated;
      if (category !== '전체') category = updated.product.category;
      render();
      showList();
      message('저장했습니다.');
    } catch (error) {
      if (!active.signal.aborted) message(error instanceof TypeError ? '저장하지 못했습니다. 연결을 확인해 주세요.' : error.message, true);
    } finally {
      if (active === session) saving(false);
    }
  });

  get('add-rule').onclick = () => appendRule().focus();
  get('cancel').onclick = showList;
  get('reload').onclick = load;
  for (const tab of tabs) tab.onclick = () => {
    category = tab.dataset.category;
    message('');
    render();
  };
  search.addEventListener('input', () => { message(''); render(); });
  panel.addEventListener('catalog-open', load);
  panel.addEventListener('catalog-close', clear);
})();

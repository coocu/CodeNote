document.querySelectorAll('[data-file-area]').forEach(tools => {
  'use strict';
  const area = tools.dataset.fileArea;
  if (!['phone', 'partner'].includes(area)) return;
  const api = '/api/' + area + '/';
  const get = name => document.getElementById(area + '-' + name);
  const panel = tools.closest('[data-modal-panel]');
  const label = panel.querySelector('h2').textContent.trim();
  const list = get('list');
  const all = get('all');
  const remove = get('delete');
  const progress = get('progress');
  const dates = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short'
  });
  let manager = false;
  let operation = null;
  let current = null;
  let parent = null;
  let files = [];

  function say(message, error = false) {
    get('feedback').textContent = message;
    get('feedback').dataset.error = String(error);
  }

  function report(message, ratio) {
    progress.hidden = false;
    get('transfer').textContent = message;
    if (ratio == null) {
      get('meter').removeAttribute('value');
      get('percent').textContent = '';
    } else {
      const percent = Math.min(100, Math.floor(100 * ratio));
      get('meter').value = percent;
      get('percent').textContent = percent + '%';
    }
  }

  function folderForm(open) {
    get('new-folder').setAttribute('aria-expanded', String(open));
    get('folder-form').hidden = !open;
    get('folder-form').reset();
    if (open) get('folder-name').focus();
  }

  function selection() {
    return Array.from(list.querySelectorAll('input:checked'), box => files[box.dataset.index]);
  }

  function updateSelection() {
    const count = selection().length;
    all.checked = count > 0 && count === files.length;
    all.indeterminate = count > 0 && !all.checked;
    all.disabled = !!operation || !files.length;
    get('count').textContent = count + ' / ' + files.length + '개 선택';
    get('download').disabled = !!operation || !count;
    remove.disabled = remove.hidden || get('download').disabled;
  }

  function busy(value) {
    tools.setAttribute('aria-busy', String(value));
    for (const control of tools.querySelectorAll('button,input')) control.disabled = value;
    updateSelection();
  }

  function reset() {
    operation?.abort();
    operation = current = parent = null;
    manager = false;
    files = [];
    tools.classList.remove('dragging');
    get('picker').value = get('folder-picker').value = '';
    get('crumbs').replaceChildren();
    get('root').removeAttribute('aria-current');
    list.replaceChildren();
    get('up').hidden = get('empty').hidden = get('retry').hidden = true;
    get('manager').hidden = remove.hidden = progress.hidden = true;
    get('transfer').textContent = get('percent').textContent = '';
    folderForm(false);
    say('');
    busy(false);
  }

  tools.addEventListener(area + '-close', reset);
  tools.addEventListener(area + '-login', event => {
    reset();
    if (event.detail?.status !== 'ok') return;
    manager = event.detail.canUpload === true;
    openFolder(null);
  });

  function checkStatus(status, detail) {
    if (status >= 200 && status < 300) return;
    if (status === 401 || status === 403) {
      reset();
      say('자료실 이용 권한을 다시 인증해 주세요.', true);
      throw new Error('인증이 필요합니다.');
    }
    if (status === 413) throw new Error('파일 용량이 업로드 한도를 초과했습니다.');
    throw new Error(typeof detail === 'string' ? detail : '요청을 처리하지 못했습니다.');
  }

  async function request(path, signal, body) {
    const options = {cache: 'no-store', signal};
    if (body) {
      options.method = 'POST';
      options.headers = {'Content-Type': 'application/json'};
      options.body = JSON.stringify(body);
    }
    const response = await fetch(api + path, options);
    const data = await response.json().catch(() => null);
    if (signal.aborted) throw signal.reason;
    checkStatus(response.status, data?.detail);
    return data;
  }

  // XHR exposes progress for both the request body and the downloaded file.
  async function transfer(path, body, signal, onProgress) {
    const downloading = path === 'download';
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    if (signal.aborted) throw signal.reason;
    signal.addEventListener('abort', abort, {once: true});
    try {
      await new Promise((resolve, reject) => {
        const target = downloading ? xhr : xhr.upload;
        target.onprogress = event => {
          if (!signal.aborted) onProgress(event.total ? event.loaded / event.total : null);
        };
        xhr.open('POST', api + path);
        if (downloading) xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.responseType = downloading ? 'blob' : 'json';
        xhr.onload = resolve;
        xhr.onerror = xhr.ontimeout = () => reject(new Error('연결을 확인해 주세요.'));
        xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
        xhr.send(body);
      });
      let data = xhr.response;
      if (downloading && xhr.status >= 400) {
        data = await data.text().then(JSON.parse).catch(() => null);
      }
      if (signal.aborted) throw signal.reason;
      checkStatus(xhr.status, data?.detail);
      return xhr;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async function run(action) {
    if (operation || panel.hidden) return;
    const task = new AbortController();
    operation = task;
    busy(true);
    get('retry').hidden = progress.hidden = true;
    say('');
    try {
      await action(task.signal);
    } catch (error) {
      if (!task.signal.aborted) {
        progress.hidden = true;
        get('retry').hidden = false;
        say(error instanceof TypeError ? '연결을 확인해 주세요.' : error.message, true);
      }
    } finally {
      if (operation === task) {
        operation = null;
        busy(false);
      }
    }
  }

  function fileSize(size) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit++;
    }
    return size.toFixed(unit ? 1 : 0) + ' ' + units[unit];
  }

  function row(file, index) {
    const item = get('row').content.firstElementChild.cloneNode(true);
    item.dataset.folder = String(file.is_folder);
    const box = item.querySelector('input');
    box.value = file.id;
    box.dataset.index = index;
    box.setAttribute('aria-label', file.filename + ' 선택');
    item.querySelector('bdi').textContent = file.filename;
    item.querySelector('small').textContent = file.is_folder ? '폴더' :
      fileSize(file.size_bytes) + ' · ' + dates.format(new Date(file.uploaded_at));
    item.querySelector('button').addEventListener('click', () => {
      if (file.is_folder) openFolder(file.id);
      else download([file]);
    });
    return item;
  }

  async function load(id, signal) {
    const path = id ? 'files?parent_id=' + encodeURIComponent(id) : 'files';
    const data = await request(path, signal);
    if (signal.aborted) return;
    const crumbs = get('crumbs');
    const entries = data.breadcrumbs;
    current = id;
    parent = entries[entries.length - 2]?.id || null;
    get('up').hidden = !current;
    get('root').setAttribute('aria-current', current ? 'false' : 'page');
    crumbs.replaceChildren();
    for (const entry of entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = button.title = entry.filename;
      if (entry.id === current) button.setAttribute('aria-current', 'page');
      button.addEventListener('click', () => openFolder(entry.id));
      crumbs.append(button);
    }
    crumbs.scrollLeft = crumbs.scrollWidth;
    folderForm(false);
    get('manager').hidden = !manager || data.canUpload !== true;
    remove.hidden = !manager || data.canDelete !== true;
    files = data.files.sort((a, b) => Number(b.is_folder) - Number(a.is_folder));
    list.replaceChildren(...files.map(row));
    list.scrollTop = 0;
    get('empty').hidden = files.length > 0;
  }

  function openFolder(id) {
    run(async signal => {
      say('목록을 불러오는 중…');
      await load(id, signal);
      if (!signal.aborted) say('');
    });
  }

  get('root').addEventListener('click', () => openFolder(null));
  get('up').addEventListener('click', () => openFolder(parent));
  get('refresh').addEventListener('click', () => openFolder(current));
  get('retry').addEventListener('click', () => openFolder(current));
  list.addEventListener('change', updateSelection);
  all.addEventListener('change', () => {
    for (const box of list.querySelectorAll('input')) box.checked = all.checked;
    updateSelection();
  });

  function downloadName(xhr, selected) {
    const header = xhr.getResponseHeader('Content-Disposition') || '';
    const encoded = header.match(/filename\*=UTF-8''([^;]+)/i);
    let name = header.match(/filename="([^"]+)"/i)?.[1];
    if (encoded) {
      try { name = decodeURIComponent(encoded[1]); } catch { /* Use fallback below. */ }
    }
    const single = selected.length === 1 && !selected[0].is_folder;
    return (name || (single ? selected[0].filename : label + ' 자료.zip'))
      .replace(/[\\/\u0000-\u001F\u007F]/g, '_');
  }

  function download(selected) {
    if (!selected.length) return;
    run(async signal => {
      report('다운로드 준비 중');
      const body = JSON.stringify({ids: selected.map(file => file.id)});
      const xhr = await transfer('download', body, signal, ratio => report('다운로드 중', ratio));
      if (signal.aborted) return;
      const link = document.createElement('a');
      const url = URL.createObjectURL(xhr.response);
      link.href = url;
      link.download = downloadName(xhr, selected);
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      report('다운로드 완료', 1);
    });
  }

  get('download').addEventListener('click', () => download(selection()));
  remove.addEventListener('click', () => {
    const selected = selection();
    if (!manager || remove.hidden || operation || !selected.length) return;
    const target = selected.length === 1 ? '‘' + selected[0].filename + '’' : '선택한 항목 ' + selected.length + '개';
    const warning = selected.some(file => file.is_folder) ? '폴더 안의 모든 자료도 삭제됩니다.\n' : '';
    if (!window.confirm(target + ' 삭제를 진행할까요?\n' + warning + '삭제한 자료는 복구할 수 없습니다.')) return;
    run(async signal => {
      say('삭제 중…');
      await request('delete', signal, {ids: selected.map(file => file.id)});
      await load(current, signal);
      if (!signal.aborted) say('선택한 항목을 삭제했습니다.');
    });
  });

  const canUpload = () => manager && !get('manager').hidden && !operation;
  get('new-folder').addEventListener('click', () => {
    if (canUpload()) folderForm(get('folder-form').hidden);
  });
  get('folder-cancel').addEventListener('click', () => folderForm(false));
  get('folder-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!canUpload()) return;
    const path = get('folder-name').value.trim();
    if (!path || /[\\/]/.test(path)) return say('폴더 이름을 한 개만 입력해 주세요.', true);
    run(async signal => {
      await request('folders', signal, {parent_id: current, path});
      await load(current, signal);
      if (!signal.aborted) say('폴더를 만들었습니다.');
    });
  });

  function metadata(path) {
    return path.split('/').some(part => /^(\.DS_Store|\._.*|__MACOSX|Thumbs\.db|desktop\.ini)$/i.test(part));
  }

  // A directory reader may return only a batch at a time, even for one drop.
  async function collect(entry, prefix, items, signal) {
    if (signal.aborted) throw signal.reason;
    const path = prefix + entry.name;
    if (metadata(path)) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      items.push({file, path});
      return;
    }
    const reader = entry.createReader();
    const before = items.length;
    while (!signal.aborted) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await collect(child, path + '/', items, signal);
    }
    if (before === items.length) items.push({path}); // Empty directory
  }

  function upload(picked, entries = []) {
    if (!canUpload()) return;
    run(async signal => {
      report('업로드할 자료 확인 중');
      const items = picked.map(file => ({file, path: file.webkitRelativePath || file.name}))
        .filter(item => !metadata(item.path));
      for (const entry of entries) await collect(entry, '', items, signal);
      if (signal.aborted) return;
      if (!items.length) throw new Error('업로드할 파일이나 폴더가 없습니다.');
      const total = items.reduce((sum, item) => sum + (item.file?.size || 0), 0);
      let sent = 0;
      let completed = 0;
      try {
        for (const {file, path} of items) {
          if (signal.aborted) return;
          const update = fraction => {
            const ratio = total ? (sent + (file?.size || 0) * fraction) / total : (completed + fraction) / items.length;
            report('업로드 중 (' + (completed + 1) + '/' + items.length + ') · ' + path, Math.min(.99, ratio));
          };
          update(0);
          if (file) {
            const body = new FormData();
            body.append('file', file, file.name);
            body.append('path', path);
            if (current) body.append('parent_id', current);
            await transfer('files', body, signal, update);
            sent += file.size;
          } else {
            await request('folders', signal, {parent_id: current, path});
          }
          completed++;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (completed) await load(current, signal);
        const prefix = completed ? completed + '/' + items.length + '개 저장 후 중단되었습니다. ' : '';
        throw new Error(prefix + '‘' + items[completed].path + '’ 업로드 실패 · ' + error.message);
      }
      await load(current, signal);
      if (!signal.aborted) report('업로드 완료 · ' + items.length + '개', 1);
    });
  }

  for (const [button, picker] of [['upload', 'picker'], ['upload-folder', 'folder-picker']]) {
    get(button).addEventListener('click', () => {
      if (!canUpload()) return;
      if (picker === 'folder-picker' && !('webkitdirectory' in get(picker))) {
        return say('이 브라우저는 폴더 선택을 지원하지 않습니다. 폴더를 끌어다 놓아 주세요.', true);
      }
      get(picker).click();
    });
    get(picker).addEventListener('change', () => {
      const picked = Array.from(get(picker).files);
      get(picker).value = '';
      if (picked.length) upload(picked);
    });
  }

  panel.addEventListener('dragover', event => {
    event.preventDefault();
    if (canUpload()) tools.classList.add('dragging');
  });
  panel.addEventListener('dragleave', event => {
    if (!panel.contains(event.relatedTarget)) tools.classList.remove('dragging');
  });
  panel.addEventListener('drop', event => {
    event.preventDefault();
    tools.classList.remove('dragging');
    if (!canUpload()) return;
    // File system entries are available synchronously during the drop event only.
    const items = Array.from(event.dataTransfer.items || []).filter(item => item.kind === 'file');
    if (!items.length) return upload(Array.from(event.dataTransfer.files));
    const entries = [];
    const picked = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.();
      if (entry) entries.push(entry);
      else {
        const file = item.getAsFile();
        if (file) picked.push(file);
      }
    }
    upload(picked, entries);
  });
});

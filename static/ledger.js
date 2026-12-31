'use strict';

const get = id => document.getElementById(id);
const grid = get('rows');
const ledgerTable = grid.closest('table');
const ledgerScroll = ledgerTable.closest('.scroll');
// Let the page scroll normally unless the columns need a horizontal scroll area.
if ('ResizeObserver' in window) {
  const ledgerLayout = new ResizeObserver(() => requestAnimationFrame(() => {
    if (!ledgerScroll.clientWidth) return;
    ledgerScroll.classList.toggle('fits-width', ledgerTable.offsetWidth <= ledgerScroll.clientWidth);
    grid.style.setProperty('--summary-height', ledgerTable.tHead.offsetHeight + 'px');
  }));
  for (const element of [ledgerScroll, ledgerTable, ledgerTable.tHead]) ledgerLayout.observe(element);
}
grid.addEventListener('focusin', event => {
  if (event.target.getBoundingClientRect().top < ledgerTable.tHead.getBoundingClientRect().bottom) {
    event.target.scrollIntoView({block: 'nearest', inline: 'nearest'});
  }
});
const monthButtons = document.querySelectorAll('[data-month]');
const manager = document.body.dataset.manager === 'yes';
let today = document.body.dataset.today;
let displayedMonth = today.slice(0, 7);
let calendarMonth = null;
let saved = [];
let opening = [0, 0, 0];
let safebox = null;
const labels = ['항목', '수입 계좌이체', '수입 카드', '수입 현금', '지출 계좌이체', '지출 카드', '지출 현금'];
const format = new Intl.NumberFormat('ko-KR');
const dayLabel = iso => Number(iso.slice(5, 7)) + '월 ' + Number(iso.slice(8)) + '일';
const sum = amounts => amounts.reduce((total, n) => total + (n || 0), 0);

function message(text, error = false) {
  get('message').textContent = text;
  get('message').dataset.error = String(error);
}

async function api(path, method = 'GET', data) {
  const response = await fetch(path, {method, cache: 'no-store',
    headers: data ? {'Content-Type': 'application/json'} : {},
    body: data ? JSON.stringify(data) : undefined});
  const result = await response.json().catch(() => ({}));
  if (response.ok) {
    get('login').hidden = true;
    return result;
  }
  if (response.status === 401) {
    get('login').hidden = false;
    const error = Error('인증 시간이 끝났습니다. 새 창에서 인증한 뒤 다시 시도해 주세요.');
    error.status = 401;
    throw error;
  }
  if (result.detail?.code === 'date_changed') {
    today = result.detail.today;
    for (const picker of grid.querySelectorAll('select[data-auto-today]')) {
      if (displayedMonth === today.slice(0, 7)) picker.value = today;
      else delete picker.dataset.autoToday;
    }
    throw Error('한국 날짜가 ' + dayLabel(today) + '로 바뀌었습니다. 날짜를 확인한 뒤 다시 저장해 주세요.');
  }
  const error = Error(typeof result.detail === 'string' ? result.detail : '처리하지 못했습니다. 입력 내용과 연결 상태를 확인해 주세요.');
  error.status = response.status;
  throw error;
}

function parseAmount(text) {
  text = text.trim();
  if (!text) return null;
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) throw Error('금액은 0 이상의 원 단위 숫자로 입력해 주세요.');
  const value = Number(text.replaceAll(',', ''));
  if (value > 999999999999) throw Error('금액은 12자리까지 입력할 수 있습니다.');
  return value;
}

function showAmount(cell, amount, suffix = '') {
  cell.textContent = amount == null ? '—' : format.format(amount) + suffix;
  cell.classList.toggle('negative', amount < 0);
}

function updateBalance(row) {
  const inputs = [...row.querySelectorAll('input')];
  try {
    const values = inputs.slice(1).map(input => parseAmount(input.value));
    showAmount(row.cells[8], values.every(v => v === null) ? null : sum(values.slice(0,3)) - sum(values.slice(3)));
  } catch {
    showAmount(row.cells[8], null);
  }
}

function dirty(row) {
  row.classList.add('dirty');
  updateBalance(row);
}

function action(cell, label, className, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.className = className;
  button.addEventListener('click', handler);
  cell.append(button);
}

function dayPicker() {
  const picker = document.createElement('select');
  picker.setAttribute('aria-label', '거래일');
  const [year, month] = displayedMonth.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let day = 1; day <= lastDay; day++) {
    const iso = displayedMonth + '-' + String(day).padStart(2, '0');
    picker.add(new Option(dayLabel(iso), iso));
  }
  if (displayedMonth === today.slice(0, 7)) {
    picker.value = today;
    picker.dataset.autoToday = 'true';
  }
  return picker;
}

function appendRow(record) {
  const row = grid.insertRow();
  row.dataset.id = record?.id || crypto.randomUUID();
  const dateCell = row.insertCell();
  if (record) {
    row.dataset.revision = record.revision;
    row.dataset.date = record.entry_date;
    dateCell.textContent = dayLabel(record.entry_date);
  } else {
    row.className = 'draft';
    dateCell.append(dayPicker());
  }
  for (const [i, label] of labels.entries()) {
    const input = document.createElement('input');
    input.setAttribute('aria-label', label);
    input.autocomplete = 'off';
    if (record && !manager) {
      input.readOnly = true;
      input.tabIndex = -1;
    }
    if (i === 0) {
      input.maxLength = 250;
      input.value = record?.item || '';
    } else {
      input.inputMode = 'numeric';
      const value = record?.amounts[i - 1];
      input.value = value == null ? '' : format.format(value);
    }
    row.insertCell().append(input);
  }
  row.insertCell();
  const actions = row.insertCell();
  if (!record || manager) action(actions, manager ? '저장' : '승인 요청', 'save', () => saveRow(row));
  if (record && manager) action(actions, '삭제', 'delete', () => deleteRow(row));
  updateBalance(row);
  return row;
}

function ensureDraft() {
  if (!grid.querySelector('.draft:not(.dirty)')) appendRow();
}

function showSummaryRow(id, amounts) {
  get(id).querySelectorAll('[data-value]').forEach((cell, i) => showAmount(cell, amounts[i]));
}

function addNet(balances, amounts) {
  return balances.map((n, i) => n + (amounts[i] ?? 0) - (amounts[i + 3] ?? 0));
}

function showTotals() {
  const totals = Array(6).fill(0);
  for (const record of saved) {
    record.amounts.forEach((amount, i) => { totals[i] += amount ?? 0; });
  }
  const income = sum(totals.slice(0, 3));
  const expense = sum(totals.slice(3));
  const current = addNet(opening, totals);
  // The safebox is part of total cash. Only the drawer excludes it.
  const drawerCash = current[2] - (safebox?.balance ?? 0);
  if (safebox) {
    safebox.cash = current[2];
    showAmount(get('box-drawer'), drawerCash, '원');
    showAmount(get('box-balance'), safebox.balance, '원');
    showAmount(get('box-cash'), safebox.cash, '원');
  }
  get('cash-button').disabled = !safebox;
  showAmount(get('income'), income, '원');
  showAmount(get('expense'), expense, '원');
  showAmount(get('balance'), income - expense, '원');
  showAmount(get('closing'), sum(current), '원');
  get('opening-date').textContent = dayLabel(displayedMonth + '-01');
  showSummaryRow('monthly', [...totals, income - expense]);
  const cashCell = get('monthly-cash');
  const showDrawer = Boolean(safebox?.balance || safebox?.opening);
  cashCell.classList.toggle('drawer-value', showDrawer);
  cashCell.title = '당월 현금 수입 ' + format.format(totals[2]) + '원';
  if (showDrawer) showAmount(cashCell, drawerCash);
  showSummaryRow('opening', [...opening, sum(opening)]);
  showSummaryRow('current', [...current, sum(current)]);
}

const boxDialog = get('safebox');
get('cash-button').addEventListener('click', () => {
  if (!safebox || get('sheet').disabled) return;
  const [year, month] = displayedMonth.split('-');
  get('box-month').textContent = year + '년 ' + Number(month) + '월';
  if (manager) {
    get('box-amount').value = '';
    get('box-status').textContent = '';
  }
  boxDialog.showModal();
});
get('box-close').addEventListener('click', () => boxDialog.close());
boxDialog.addEventListener('cancel', event => {
  if (get('box-close').disabled) event.preventDefault();
});

if (manager) {
  const input = get('box-amount');
  const status = get('box-status');
  const deposit = get('box-deposit');
  const withdraw = get('box-withdraw');
  input.addEventListener('input', () => { status.textContent = ''; });
  deposit.addEventListener('click', () => transfer(1));
  withdraw.addEventListener('click', () => transfer(-1));

  async function transfer(direction) {
    if (!safebox || deposit.disabled) return;
    try {
      const amount = parseAmount(input.value);
      if (!amount) throw Error('1원 이상 입력해 주세요.');
      if (direction > 0 && amount > safebox.cash - safebox.balance) throw Error('시재보다 많이 넣을 수 없습니다.');
      if (direction < 0 && amount > safebox.balance) throw Error('세이프박스 잔액보다 많이 꺼낼 수 없습니다.');
      deposit.disabled = withdraw.disabled = input.disabled = get('box-close').disabled = true;
      status.dataset.error = 'false';
      status.textContent = '저장 중…';
      safebox = await api('/api/staff/ledger/safebox/' + displayedMonth.replace('-', '/'), 'POST', {
        change: direction * amount, expected_balance: safebox.balance, expected_cash: safebox.cash
      });
      input.value = '';
      showTotals();
      status.textContent = format.format(amount) + (direction > 0 ? '원을 넣었습니다.' : '원을 꺼냈습니다.');
    } catch (error) {
      status.dataset.error = 'true';
      status.textContent = error.message;
    } finally {
      deposit.disabled = withdraw.disabled = input.disabled = get('box-close').disabled = false;
    }
  }
}

function insertSaved(record) {
  saved.push(record);
  const next = [...grid.rows].find(r => r.classList.contains('draft') || r.dataset.date > record.entry_date);
  grid.insertBefore(appendRow(record), next || null);
}

function showApprovalCount() {
  const count = get('approval-list').childElementCount;
  get('approval-count').textContent = '(' + count + '건)';
  get('approvals').hidden = !count;
}

function showApprovals(records) {
  const list = get('approval-list');
  list.replaceChildren();
  for (const record of records) {
    const card = document.createElement('article');
    const detail = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = record.entry_date + ' · ' + record.item;
    const amounts = document.createElement('div');
    amounts.textContent = record.amounts.flatMap((amount, i) =>
      amount == null ? [] : [labels[i + 1] + ' ' + format.format(amount) + '원']).join(' / ');
    detail.append(title, amounts);
    const actions = document.createElement('div');
    action(actions, '승인', 'save', () => review(record, card, 'approve'));
    action(actions, '반려', 'delete', () => review(record, card, 'reject'));
    card.append(detail, actions);
    list.append(card);
  }
  showApprovalCount();
}

async function review(record, card, decision) {
  const approve = decision === 'approve';
  if (get('sheet').disabled || !confirm(record.entry_date + ' · ' + record.item + '\n이 거래를 ' + (approve ? '승인' : '반려') + '할까요?')) return;
  get('sheet').disabled = true;
  try {
    const result = await api('/api/staff/ledger/' + record.id + '/review', 'POST', {decision});
    card.remove();
    showApprovalCount();
    if (approve) {
      const month = result.entry_date.slice(0, 7);
      if (month === displayedMonth) insertSaved(result);
      if (month < displayedMonth) opening = addNet(opening, result.amounts);
      showTotals();
    }
    message(approve ? result.entry_date + ' 거래를 승인해 가계부에 반영했습니다.' : '거래 요청을 반려했습니다.');
  } catch (error) {
    if (error.status === 409) {
      card.remove();
      showApprovalCount();
      message('다른 관리자가 이미 처리했습니다. 다시 불러오기를 눌러 최신 장부를 확인해 주세요.', true);
    } else message(error.message, true);
  } finally {
    get('sheet').disabled = false;
  }
}

async function saveRow(row) {
  if (get('sheet').disabled) return;
  const creating = row.classList.contains('draft');
  const inputs = [...row.querySelectorAll('input')];
  try {
    const item = inputs[0].value.trim();
    const amounts = inputs.slice(1).map(input => parseAmount(input.value));
    if (!item || amounts.every(v => v === null)) throw Error('항목과 금액을 한 칸 이상 입력해 주세요.');
    const id = row.dataset.id;
    const fields = {item, amounts};
    get('sheet').disabled = true;
    const picker = row.querySelector('select');
    const dateField = picker?.hasAttribute('data-auto-today') ? 'expected_date' : 'entry_date';
    const result = creating
      ? await api('/api/staff/ledger', 'POST', {...fields, id, [dateField]: picker.value})
      : await api('/api/staff/ledger/' + id, 'PUT', {...fields, revision: Number(row.dataset.revision)});
    const date = result.entry_date || saved.find(r => r.id === id).entry_date;
    if (creating && ['pending', 'rejected'].includes(result.approval_status)) {
      row.remove();
      ensureDraft();
      message(result.approval_status === 'pending' ? dayLabel(date) + ' 거래의 승인을 요청했습니다.' : '이미 반려된 거래 요청입니다.');
      return;
    }
    if (date.slice(0, 7) === displayedMonth) {
      const record = {id, ...fields, entry_date: date, revision: result.revision};
      if (creating) {
        insertSaved(record);
        row.remove();
      } else {
        Object.assign(saved.find(r => r.id === id), record);
        const replacement = appendRow(record);
        row.replaceWith(replacement);
      }
    } else row.remove();
    ensureDraft();
    showTotals();
    message(dayLabel(date) + ' 거래를 저장했습니다.');
  } catch (error) {
    message(error.message, true);
  } finally {
    get('sheet').disabled = false;
  }
}

async function deleteRow(row) {
  if (!confirm('이 거래를 가계부에서 삭제할까요?')) return;
  get('sheet').disabled = true;
  try {
    await api('/api/staff/ledger/' + row.dataset.id + '?revision=' + row.dataset.revision, 'DELETE');
    saved = saved.filter(r => r.id !== row.dataset.id);
    row.remove();
    showTotals();
    message('거래를 삭제했습니다.');
  } catch (error) {
    message(error.message, true);
  } finally {
    get('sheet').disabled = false;
  }
}

function selectMonth(month) {
  const [year, m] = month.split('-');
  get('year').textContent = year + '년';
  get('previous-year').disabled = Number(year) <= 1901;
  get('next-year').disabled = Number(year) >= 9998;
  for (const button of monthButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.month === m));
  }
  if (manager) {
    get('export').href = '/staff/ledger/export/' + year;
    get('export').textContent = year + '년 엑셀 내려받기';
  }
}

async function loadMonth(month = displayedMonth) {
  if (grid.querySelector('.dirty') && !confirm('저장하지 않은 입력을 버리고 장부를 불러올까요?')) return;
  get('sheet').disabled = true;
  try {
    const [year, m] = month.split('-');
    const result = await api('/api/staff/ledger/' + year + '/' + m);
    if (!Array.isArray(result.opening) || result.opening.length !== 3) {
      throw Error('전월 이월금을 불러오지 못했습니다. 다시 불러오기를 눌러 주세요.');
    }
    opening = result.opening;
    safebox = result.safebox ?? null;
    today = result.today;
    saved = result.entries;
    if (manager) showApprovals(result.pending || []);
    displayedMonth = month;
    selectMonth(month);
    grid.replaceChildren();
    saved.forEach(appendRow);
    ensureDraft();
    showTotals();
    ledgerScroll.scrollTop = 0;
    message(!saved.length ? '이 달에 저장된 거래가 없습니다.' : '');
  } catch (error) {
    message(error.message, true);
  } finally {
    get('sheet').disabled = false;
  }
}

function calendarAmount(label, raw) {
  const line = document.createElement('div');
  line.className = label === '수입' ? 'calendar-income' : 'calendar-expense';
  const kind = document.createElement('span');
  kind.textContent = label;
  const amount = document.createElement('strong');
  amount.textContent = format.format(BigInt(raw));
  line.append(kind, amount);
  return line;
}

function drawCalendar(month, days, currentDate) {
  const [year, m] = month.split('-').map(Number);
  const firstWeekday = new Date(Date.UTC(year, m - 1, 1)).getUTCDay();
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const byDate = new Map(days.map(day => [day.date, day]));
  const body = document.createDocumentFragment();
  for (let start = 1 - firstWeekday; start <= lastDay; start += 7) {
    const week = document.createElement('tr');
    for (let day = start; day < start + 7; day++) {
      const cell = week.insertCell();
      if (day < 1 || day > lastDay) {
        cell.className = 'outside-month';
        continue;
      }
      const iso = month + '-' + String(day).padStart(2, '0');
      const date = document.createElement('time');
      date.dateTime = iso;
      date.textContent = day;
      if (iso === currentDate) date.setAttribute('aria-current', 'date');
      cell.append(date);
      const amounts = byDate.get(iso);
      if (amounts && amounts.income !== '0') cell.append(calendarAmount('수입', amounts.income));
      if (amounts && amounts.expense !== '0') cell.append(calendarAmount('지출', amounts.expense));
    }
    body.append(week);
  }
  get('calendar-days').replaceChildren(body);
  get('calendar-title').textContent = year + '년 ' + m + '월';
}

function displayCalendar(month) {
  calendarMonth = month;
  const active = month !== null;
  get('calendar-view').hidden = !active;
  get('ledger-view').hidden = active;
  get('calendar-toggle').setAttribute('aria-pressed', String(active));
  selectMonth(month ?? displayedMonth);
}

async function loadCalendar(month) {
  if (get('sheet').disabled) return;
  get('sheet').disabled = true;
  try {
    const result = await api('/api/staff/ledger/calendar/' + month.replace('-', '/'));
    drawCalendar(month, result.days, result.today);
    displayCalendar(month);
    message(result.days.length ? '' : '이 달에 저장된 거래가 없습니다.');
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      get('calendar-days').replaceChildren();
      displayCalendar(null);
      if (error.status === 403) get('calendar-toggle').hidden = true;
    }
    message(error.message, true);
  } finally {
    get('sheet').disabled = false;
  }
}

get('calendar-toggle').addEventListener('click', async () => {
  if (calendarMonth === null) return loadCalendar(displayedMonth);
  const selected = calendarMonth;
  displayCalendar(null);
  message('');
  if (selected !== displayedMonth) await loadMonth(selected);
});

grid.addEventListener('input', e => {
  if (e.target.matches('input:not([readonly])')) dirty(e.target.closest('tr'));
});
grid.addEventListener('change', e => {
  if (!e.target.matches('select')) return;
  delete e.target.dataset.autoToday;
  dirty(e.target.closest('tr'));
});
grid.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.isComposing || !e.target.matches('input:not([readonly])')) return;
  e.preventDefault();
  const row = e.target.closest('tr');
  let next = e.shiftKey ? row.previousElementSibling : row.nextElementSibling;
  if (!next && !e.shiftKey && row.matches('.draft.dirty')) next = appendRow();
  next?.cells[e.target.closest('td').cellIndex].querySelector('input')?.focus();
});
grid.addEventListener('paste', e => {
  if (!e.target.matches('input:not([readonly])')) return;
  const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n$/, '');
  if (!/[\t\n]/.test(text)) return;
  e.preventDefault();
  const row = e.target.closest('tr');
  const start = e.target.closest('td').cellIndex;
  const pasted = text.split('\n').map(line => line.split('\t'));
  if (pasted.some(cells => start + cells.length > 9) || (pasted.length > 1 && !row.matches('.draft'))) {
    message('항목부터 지출 현금까지 붙여넣을 수 있습니다. 여러 줄은 새 거래 행에 붙여넣어 주세요.', true);
    return;
  }
  let target = row;
  pasted.forEach((cells, index) => {
    if (index) {
      const newRow = appendRow();
      const picker = newRow.querySelector('select');
      const original = row.querySelector('select');
      picker.value = original.value;
      if (!original.hasAttribute('data-auto-today')) delete picker.dataset.autoToday;
      target.after(newRow);
      target = newRow;
    }
    cells.forEach((v, i) => { target.cells[start + i].querySelector('input').value = v; });
    dirty(target);
  });
  message(manager ? '붙여넣었습니다. 각 행의 내용을 확인한 뒤 저장해 주세요.' : '붙여넣었습니다. 각 행의 내용을 확인한 뒤 승인을 요청해 주세요.');
});
window.addEventListener('beforeunload', e => {
  if (grid.querySelector('.dirty')) { e.preventDefault(); e.returnValue = ''; }
});
function navigateMonth(month) {
  if (calendarMonth) return loadCalendar(month);
  return loadMonth(month);
}

for (const button of monthButtons) {
  button.addEventListener('click', () => {
    const selected = calendarMonth ?? displayedMonth;
    const month = selected.slice(0, 5) + button.dataset.month;
    if (month !== selected) navigateMonth(month);
  });
}
function changeYear(offset) {
  const selected = calendarMonth ?? displayedMonth;
  const year = Number(selected.slice(0, 4)) + offset;
  navigateMonth(year + selected.slice(4));
}
get('previous-year').addEventListener('click', () => changeYear(-1));
get('next-year').addEventListener('click', () => changeYear(1));
get('reload').addEventListener('click', () => navigateMonth(calendarMonth ?? displayedMonth));
loadMonth();

'use strict';

const $ = id => document.getElementById(id);
let state = { readers: [], books: [], limit: 5 };
let selectedReaderId = null;
let ready = false;
let pending = false;
let dialogOperation = null;
let noticeTimer;

const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const normalized = value => String(value).toLocaleLowerCase('ru').trim();
const initials = name => name.trim().split(/\s+/).slice(0, 2).map(word => [...word][0] || '').join('').toLocaleUpperCase('ru');
const readerUrl = id => '/api/readers/' + encodeURIComponent(id);
const bookUrl = id => '/api/books/' + encodeURIComponent(id);
const loanUrl = (reader, book) => readerUrl(reader) + '/loans/' + encodeURIComponent(book);

async function request(url, method = 'GET', data) {
    const options = { method, headers: { Accept: 'application/json' } };
    if (data !== undefined) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(data);
    }
    let response;
    try { response = await fetch(url, options); }
    catch { throw new Error('Сервер недоступен. Проверьте, запущен ли Node.js.'); }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || 'Ошибка запроса (' + response.status + ').');
    return result;
}

function showView() {
    const view = location.hash === '#books' ? 'books' : 'readers';
    $('readersView').hidden = view !== 'readers';
    $('booksView').hidden = view !== 'books';
    $('breadcrumb').textContent = view === 'readers' ? 'Читатели' : 'Каталог книг';
    document.querySelectorAll('[data-view]').forEach(link => {
        const selected = link.dataset.view === view;
        link.classList.toggle('active', selected);
        if (selected) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
    });
}

function setConnection(status) {
    const indicator = $('connection');
    indicator.className = 'connection-status ' + status;
    indicator.innerHTML = '<i aria-hidden="true"></i> ' + ({
        connected: 'MySQL подключена',
        disconnected: 'Нет подключения',
        loading: 'Подключение…'
    })[status];
}

function setCreateButtons(enabled) {
    document.querySelectorAll('[data-action="reader-create"], [data-action="book-create"]').forEach(button => button.disabled = !enabled);
}

async function loadState() {
    setConnection('loading');
    $('retry').disabled = true;
    try {
        state = await request('/api/state');
        ready = true;
        $('globalError').hidden = true;
        setConnection('connected');
        if (!state.readers.some(reader => reader.id === selectedReaderId)) selectedReaderId = state.readers[0]?.id || null;
        render();
        return true;
    } catch (error) {
        ready = false;
        setConnection('disconnected');
        $('globalErrorText').textContent = error.message;
        $('globalError').hidden = false;
        render();
        return false;
    } finally {
        setCreateButtons(ready);
        $('retry').disabled = false;
    }
}

function render() {
    const total = state.books.reduce((sum, book) => sum + book.total, 0);
    const available = state.books.reduce((sum, book) => sum + book.available, 0);
    const loans = state.readers.reduce((sum, reader) => sum + reader.loans.length, 0);
    const show = value => ready ? value.toLocaleString('ru-RU') : '—';
    $('readerCount').textContent = show(state.readers.length);
    $('loanCount').textContent = show(loans);
    $('availableCount').textContent = show(available);
    $('bookCount').textContent = show(state.books.length);
    $('totalCount').textContent = show(total);
    $('catalogAvailable').textContent = show(available);
    $('sidebarLimit').textContent = state.limit + ' книг на читателя';
    renderReaders();
    renderReaderDetail();
    renderCatalog();
}

function renderReaders() {
    const query = normalized($('readerSearch').value);
    const readers = state.readers.filter(reader => normalized(reader.fullName + ' ' + reader.id).includes(query));
    $('readerListCount').textContent = readers.length;
    if (!ready) {
        $('readerList').innerHTML = '<div class="empty-state">Данные пока недоступны.</div>';
        return;
    }
    $('readerList').innerHTML = readers.length ? readers.map(reader => {
        const selected = reader.id === selectedReaderId;
        return `<button type="button" class="reader-row ${selected ? 'selected' : ''}" data-action="reader-select" data-id="${escapeHTML(reader.id)}" aria-pressed="${selected}">
            <span class="avatar" aria-hidden="true">${escapeHTML(initials(reader.fullName))}</span>
            <span class="reader-meta"><span class="reader-name">${escapeHTML(reader.fullName)}</span><span class="reader-id">${escapeHTML(reader.id)}</span></span>
            <span class="loan-count">${reader.loans.length} / ${state.limit}</span>
        </button>`;
    }).join('') : `<div class="empty-state"><strong>${query ? 'Ничего не найдено' : 'Читателей пока нет'}</strong>${query ? 'Попробуйте изменить запрос.' : 'Добавьте первого читателя.'}</div>`;
}

function renderReaderDetail() {
    const reader = ready && state.readers.find(item => item.id === selectedReaderId);
    if (!reader) {
        $('readerDetail').innerHTML = '<div class="empty-state"><strong>Карточка читателя</strong>Выберите читателя в списке.</div>';
        return;
    }
    const count = reader.loans.length;
    const percent = Math.min(100, count / state.limit * 100);
    $('readerDetail').innerHTML = `
        <div class="detail-top">
            <div class="person-heading">
                <span class="avatar" aria-hidden="true">${escapeHTML(initials(reader.fullName))}</span>
                <div class="person-meta"><h2>${escapeHTML(reader.fullName)}</h2><div class="reader-id">ID: ${escapeHTML(reader.id)}</div></div>
            </div>
            <div class="person-actions">
                <button class="btn btn-outline-secondary btn-sm" type="button" data-action="reader-edit">Редактировать</button>
                <button class="btn btn-outline-danger btn-sm" type="button" data-action="reader-delete">Удалить</button>
            </div>
            <div class="loan-progress">
                <div class="progress-label"><span>Книг на руках</span><strong>${count} из ${state.limit}</strong></div>
                <div class="progress-track" role="progressbar" aria-label="Лимит книг" aria-valuemin="0" aria-valuemax="${state.limit}" aria-valuenow="${count}"><div class="progress-fill ${count >= state.limit ? 'full' : ''}" style="width:${percent}%"></div></div>
            </div>
        </div>
        <div class="loans-heading">
            <h2>Выданные книги</h2>
            <button type="button" class="btn btn-primary btn-sm" data-action="loan-issue"><span aria-hidden="true">＋</span> Выдать книгу</button>
        </div>
        <div class="loan-list">${count ? reader.loans.map(loan => `
            <article class="loan-row">
                <span class="book-mark" aria-hidden="true">▤</span>
                <div class="book-meta"><div class="book-title">${escapeHTML(loan.title)}</div><div class="book-author">${escapeHTML(loan.author)}</div></div>
                <div class="loan-actions">
                    <button class="btn btn-outline-secondary btn-sm" type="button" data-action="loan-transfer" data-id="${loan.bookId}">Передать</button>
                    <button class="btn btn-outline-secondary btn-sm" type="button" data-action="loan-return" data-id="${loan.bookId}">Вернуть</button>
                </div>
            </article>`).join('') : '<div class="empty-state"><strong>Нет выданных книг</strong>Выдайте книгу из каталога.</div>'}</div>`;
}

function renderCatalog() {
    const query = normalized($('bookSearch').value);
    const filter = $('bookFilter').value;
    const books = state.books.filter(book =>
        normalized(book.title + ' ' + book.author).includes(query) &&
        (filter === 'all' || (filter === 'available' ? book.available > 0 : book.available === 0)));
    $('catalogCount').textContent = books.length;
    if (!ready) {
        $('catalogBody').innerHTML = '<tr><td colspan="5" class="empty-state">Данные пока недоступны.</td></tr>';
        return;
    }
    $('catalogBody').innerHTML = books.length ? books.map(book => `
        <tr>
            <td><div class="book-info"><span class="book-mark" aria-hidden="true">▤</span><div class="book-meta"><div class="book-title">${escapeHTML(book.title)}</div><div class="book-author">${escapeHTML(book.author)}</div></div></div></td>
            <td class="number">${book.total}</td>
            <td class="number">${book.issued}</td>
            <td><span class="availability ${book.available === 0 ? 'out' : ''}">${book.available}</span></td>
            <td><div class="catalog-actions"><button type="button" class="btn btn-outline-secondary btn-sm" data-action="book-edit" data-id="${book.id}">Изменить</button><button type="button" class="btn btn-outline-danger btn-sm" data-action="book-delete" data-id="${book.id}">Удалить</button></div></td>
        </tr>`).join('') : '<tr><td colspan="5" class="empty-state">Книги не найдены.</td></tr>';
}

function notify(message) {
    clearTimeout(noticeTimer);
    $('notificationText').textContent = message;
    $('notification').hidden = false;
    noticeTimer = setTimeout(() => { $('notification').hidden = true; }, 5000);
}

function openDialog({ title, description = '', fields = '', submit = 'Сохранить', danger = false, perform, success }) {
    $('dialogTitle').textContent = title;
    $('dialogDescription').textContent = description;
    $('dialogDescription').hidden = !description;
    $('dialogFields').innerHTML = fields;
    $('dialogError').textContent = '';
    $('dialogError').hidden = true;
    $('dialogSubmit').textContent = submit;
    $('dialogSubmit').className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
    $('dialogSubmit').disabled = false;
    dialogOperation = { perform, success };
    $('actionDialog').showModal();
}

function textField(name, label, value = '', placeholder = '') {
    return `<div class="form-group"><label class="form-label" for="field-${name}">${label}</label><input class="form-control" id="field-${name}" name="${name}" value="${escapeHTML(value)}" placeholder="${escapeHTML(placeholder)}" required maxlength="200" autocomplete="off"></div>`;
}

function selectField(name, label, options) {
    return `<div class="form-group"><label class="form-label" for="field-${name}">${label}</label><select class="form-select" id="field-${name}" name="${name}" required><option value="" selected disabled>Выберите…</option>${options.map(option => `<option value="${escapeHTML(option.value)}">${escapeHTML(option.label)}</option>`).join('')}</select></div>`;
}

function editReader(reader) {
    openDialog({
        title: reader ? 'Редактировать читателя' : 'Добавить читателя',
        description: reader ? 'ID: ' + reader.id + ' — не изменяется.' : 'ID будет присвоен автоматически.',
        fields: textField('fullName', 'ФИО читателя', reader?.fullName, 'Иванов Иван Иванович'),
        submit: reader ? 'Сохранить' : 'Добавить',
        perform: async data => {
            const result = await request(reader ? readerUrl(reader.id) : '/api/readers', reader ? 'PUT' : 'POST', { fullName: data.get('fullName') });
            selectedReaderId = result.id;
            $('readerSearch').value = '';
        },
        success: reader ? 'Информация о читателе обновлена.' : 'Читатель добавлен.'
    });
}

function editBook(book) {
    const fields = textField('title', 'Название книги', book?.title, 'Название') +
        textField('author', 'ФИО автора', book?.author, 'Автор книги') +
        `<div class="form-group"><label class="form-label" for="field-total">Общее количество экземпляров</label><input class="form-control" id="field-total" name="total" type="number" value="${book?.total ?? 1}" min="0" max="1000000" step="1" required><div class="form-text">${book ? 'Сейчас выдано: ' + book.issued + '. ' : ''}Доступность рассчитывается автоматически.</div></div>`;
    openDialog({
        title: book ? 'Редактировать книгу' : 'Добавить книгу',
        fields,
        submit: book ? 'Сохранить' : 'Добавить',
        perform: data => request(book ? bookUrl(book.id) : '/api/books', book ? 'PUT' : 'POST', {
            title: data.get('title'), author: data.get('author'), total: Number(data.get('total'))
        }),
        success: book ? 'Информация о книге обновлена.' : 'Книга добавлена в каталог.'
    });
}

function issueBook(reader) {
    if (!state.books.length) return openDialog({
        title: 'Выдать книгу',
        description: 'В каталоге пока нет книг. Сначала добавьте книгу в каталог.',
        submit: 'Перейти в каталог',
        perform: async () => { location.hash = '#books'; }
    });
    const choices = state.books.map(book => ({
        value: book.id,
        label: book.title + ' — ' + book.author + ' (доступно: ' + book.available + (reader.loans.some(loan => loan.bookId === book.id) ? '; уже выдана' : '') + ')'
    }));
    openDialog({
        title: 'Выдать книгу',
        description: reader.fullName + ' · книг на руках: ' + reader.loans.length + ' из ' + state.limit,
        fields: selectField('bookId', 'Книга из каталога', choices),
        submit: 'Выдать',
        perform: data => request(readerUrl(reader.id) + '/loans', 'POST', { bookId: Number(data.get('bookId')) }),
        success: 'Книга выдана читателю.'
    });
}

function transferBook(reader, loan) {
    const readers = state.readers.filter(item => item.id !== reader.id);
    if (!readers.length) return openDialog({
        title: 'Передать книгу',
        description: 'Нет другого читателя для передачи. Добавьте нового читателя.',
        submit: 'Добавить читателя',
        perform: async () => { setTimeout(() => editReader(), 0); }
    });
    openDialog({
        title: 'Передать книгу',
        description: '«' + loan.title + '» · от ' + reader.fullName,
        fields: selectField('readerId', 'Получатель', readers.map(item => ({
            value: item.id, label: item.fullName + ' (' + item.loans.length + '/' + state.limit + (item.loans.some(other => other.bookId === loan.bookId) ? '; уже есть книга' : '') + ')'
        }))),
        submit: 'Передать',
        perform: data => request(loanUrl(reader.id, loan.bookId), 'PATCH', { readerId: data.get('readerId') }),
        success: 'Книга передана другому читателю.'
    });
}

document.addEventListener('click', event => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const { action, id } = button.dataset;
    if (action === 'notice-close') { $('notification').hidden = true; return; }
    if (action === 'dialog-close') { if (!pending) $('actionDialog').close(); return; }
    if (!ready) return;
    if (action === 'reader-select') {
        selectedReaderId = id;
        renderReaders();
        renderReaderDetail();
        return;
    }
    const reader = state.readers.find(item => item.id === selectedReaderId);
    const book = state.books.find(item => item.id === Number(id));
    const loan = reader?.loans.find(item => item.bookId === Number(id));
    switch (action) {
        case 'reader-create': editReader(); break;
        case 'reader-edit': if (reader) editReader(reader); break;
        case 'reader-delete':
            if (reader) openDialog({
                title: 'Удалить читателя?',
                description: reader.fullName + '. ' + (reader.loans.length ? 'Все выданные ему книги (' + reader.loans.length + ') будут возвращены в библиотеку.' : 'Читатель будет удалён из списка.'),
                submit: 'Удалить', danger: true,
                perform: () => request(readerUrl(reader.id), 'DELETE'),
                success: 'Читатель удалён.'
            });
            break;
        case 'book-create': editBook(); break;
        case 'book-edit': if (book) editBook(book); break;
        case 'book-delete':
            if (book) openDialog({
                title: 'Удалить книгу?',
                description: '«' + book.title + '» — ' + book.author + '. ' + (book.issued ? 'Сначала необходимо вернуть все выданные экземпляры.' : 'Книга и её экземпляры будут удалены из каталога.'),
                submit: 'Удалить', danger: true,
                perform: () => request(bookUrl(book.id), 'DELETE'),
                success: 'Книга удалена из каталога.'
            });
            break;
        case 'loan-issue': if (reader) issueBook(reader); break;
        case 'loan-transfer': if (reader && loan) transferBook(reader, loan); break;
        case 'loan-return':
            if (reader && loan) openDialog({
                title: 'Вернуть книгу?',
                description: '«' + loan.title + '» будет возвращена в библиотеку. Читатель: ' + reader.fullName + '.',
                submit: 'Вернуть',
                perform: () => request(loanUrl(reader.id, loan.bookId), 'DELETE'),
                success: 'Книга возвращена в библиотеку.'
            });
            break;
    }
});

$('actionForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || !dialogOperation) return;
    const operation = dialogOperation;
    const data = new FormData(event.currentTarget);
    const label = $('dialogSubmit').textContent;
    pending = true;
    $('dialogError').hidden = true;
    $('dialogSubmit').disabled = true;
    $('dialogSubmit').textContent = 'Подождите…';
    try {
        await operation.perform(data);
        $('actionDialog').close();
        if (operation.success) {
            notify(operation.success);
            await loadState();
        }
    } catch (error) {
        $('dialogError').textContent = error.message;
        $('dialogError').hidden = false;
    } finally {
        pending = false;
        $('dialogSubmit').disabled = false;
        $('dialogSubmit').textContent = label;
    }
});

$('actionDialog').addEventListener('cancel', event => { if (pending) event.preventDefault(); });
$('actionDialog').addEventListener('close', () => { if (!$('actionDialog').open) dialogOperation = null; });
$('readerSearch').addEventListener('input', renderReaders);
$('bookSearch').addEventListener('input', renderCatalog);
$('bookFilter').addEventListener('change', renderCatalog);
$('retry').addEventListener('click', loadState);
window.addEventListener('hashchange', showView);
showView();
setCreateButtons(false);
loadState();

'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createDatabase } = require('./db');

const PUBLIC = path.join(__dirname, 'public');
const staticFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/favicon.svg': ['favicon.svg', 'image/svg+xml']
};

class HttpError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function json(res, status, value, headers = {}) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers
    });
    res.end(JSON.stringify(value));
}

function notFound(message = 'Маршрут не найден.') {
    throw new HttpError(404, 'NOT_FOUND', message);
}

function invalid(message) {
    throw new HttpError(400, 'INVALID_DATA', message);
}

function requiredText(value, label) {
    if (typeof value !== 'string' || value.trim().length === 0 || [...value.trim()].length > 200) {
        invalid(label + ': введите от 1 до 200 символов.');
    }
    return value.trim();
}

function readerId(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(value)) invalid('Некорректный ID читателя.');
    return value;
}

function bookId(value) {
    if (typeof value === 'string' && !/^\d+$/.test(value)) invalid('Некорректный ID книги.');
    if (typeof value !== 'string' && typeof value !== 'number') invalid('Некорректный ID книги.');
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 4294967295) invalid('Некорректный ID книги.');
    return n;
}

function bookData(body) {
    if (!Number.isInteger(body.total) || body.total < 0 || body.total > 1000000) {
        invalid('Количество экземпляров должно быть целым числом от 0 до 1 000 000.');
    }
    return { author: requiredText(body.author, 'ФИО автора'), title: requiredText(body.title, 'Название'), total: body.total };
}

async function bodyJSON(req) {
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Ожидается Content-Type: application/json.');
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        length += bytes.length;
        if (length > 32768) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Запрос слишком большой.');
        chunks.push(bytes);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { invalid('Некорректный JSON.'); }
    if (!value || Array.isArray(value) || typeof value !== 'object') invalid('Ожидается объект JSON.');
    return value;
}

async function api(req, res, db, parts) {
    const method = req.method;
    const [, resource, id, subresource, subid] = parts;
    const isReader = resource === 'readers';
    const isBook = resource === 'books';
    if (resource === 'state' && parts.length === 2 && method === 'GET') return json(res, 200, await db.state());
    if (!isReader && !isBook) notFound();

    if (method === 'GET') {
        if (parts.length > 3 && !(isReader && parts.length === 4 && subresource === 'loans')) notFound();
        const state = await db.state();
        const records = isReader ? state.readers : state.books;
        if (parts.length === 2) return json(res, 200, records);
        const key = isReader ? readerId(id) : bookId(id);
        const record = records.find(item => item.id === key);
        if (!record) notFound(isReader ? 'Читатель не найден.' : 'Книга не найдена.');
        return json(res, 200, subresource === 'loans' ? record.loans : record);
    }

    if (parts.length === 2 && method === 'POST') {
        const body = await bodyJSON(req);
        const result = isReader
            ? await db.mutate('reader_create', { readerId: 'R-' + randomUUID().replace(/-/g, '').slice(0, 24), fullName: requiredText(body.fullName, 'ФИО читателя') })
            : await db.mutate('book_create', bookData(body));
        return json(res, 201, result, { Location: '/api/' + resource + '/' + result.id });
    }

    if (parts.length === 3 && method === 'PUT') {
        const body = await bodyJSON(req);
        if ('id' in body && body.id !== (isReader ? readerId(id) : bookId(id))) invalid('ID нельзя изменить.');
        const result = isReader
            ? await db.mutate('reader_update', { readerId: readerId(id), fullName: requiredText(body.fullName, 'ФИО читателя') })
            : await db.mutate('book_update', { bookId: bookId(id), ...bookData(body) });
        return json(res, 200, result);
    }

    if (parts.length === 3 && method === 'DELETE') {
        await db.mutate(isReader ? 'reader_delete' : 'book_delete', isReader ? { readerId: readerId(id) } : { bookId: bookId(id) });
        return json(res, 200, { ok: true });
    }

    if (isReader && subresource === 'loans') {
        const key = readerId(id);
        if (parts.length === 4 && method === 'POST') {
            const body = await bodyJSON(req);
            const result = await db.mutate('issue', { readerId: key, bookId: bookId(body.bookId) });
            return json(res, 201, result, { Location: '/api/readers/' + key + '/loans/' + result.id });
        }
        if (parts.length === 5 && method === 'DELETE') {
            await db.mutate('return', { readerId: key, bookId: bookId(subid) });
            return json(res, 200, { ok: true });
        }
        if (parts.length === 5 && method === 'PATCH') {
            const body = await bodyJSON(req);
            const result = await db.mutate('transfer', { readerId: key, bookId: bookId(subid), targetId: readerId(body.readerId) });
            return json(res, 200, result);
        }
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Операция не поддерживается.');
}

function createHandler(db) {
    return async (req, res) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
                let parts;
                try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
                catch { invalid('Некорректный URL.'); }
                return await api(req, res, db, parts);
            }
            const file = staticFiles[url.pathname];
            if (!file || !['GET', 'HEAD'].includes(req.method)) notFound();
            const content = await fs.readFile(path.join(PUBLIC, file[0]));
            res.writeHead(200, {
                'Content-Type': file[1],
                'Content-Length': content.length,
                'Cache-Control': 'no-cache',
                'X-Content-Type-Options': 'nosniff'
            });
            res.end(req.method === 'HEAD' ? undefined : content);
        } catch (error) {
            const status = error.status || 500;
            if (!error.status) console.error(error);
            json(res, status, { code: error.code || 'INTERNAL_ERROR', message: error.status ? error.message : 'Внутренняя ошибка сервера.' });
        }
    };
}

async function main() {
    const db = createDatabase();
    if (process.argv.includes('--check-db')) {
        const state = await db.state();
        console.log('MySQL OK. Читателей: ' + state.readers.length + ', книг: ' + state.books.length);
        return;
    }
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный PORT.');
    const server = http.createServer(createHandler(db));
    server.on('error', error => {
        console.error('Ошибка запуска сервера:', error.message);
        process.exitCode = 1;
    });
    server.listen(port, '127.0.0.1', () => {
        console.log('Кабинет библиотекаря: http://127.0.0.1:' + port);
        db.initialize().then(() => console.log('MySQL подключена.')).catch(error => console.error(error.message));
    });
}

if (require.main === module) main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { createHandler, requiredText, bookData, bookId, readerId };

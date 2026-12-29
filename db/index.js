'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LIMIT = 5;

function loadConfig() {
    const envFile = path.join(ROOT, '.env');
    if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
    const env = process.env;
    const name = env.DB_NAME || 'library_home_loans';
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(name)) {
        throw new Error('DB_NAME: используйте только латинские буквы, цифры и подчёркивания.');
    }
    const port = Number(env.DB_PORT || 3306);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный DB_PORT.');
    const windowsClient = 'C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin\\mysql.exe';
    return {
        host: env.DB_HOST || '127.0.0.1',
        port,
        user: env.DB_USER || 'root',
        password: env.DB_PASSWORD || '',
        name,
        client: env.MYSQL_CLIENT || (fs.existsSync(windowsClient) ? windowsClient : 'mysql')
    };
}

// SQL values are encoded as hexadecimal UTF-8 literals rather than interpolated
// as quoted strings. Quotes, comments, backslashes, and newlines cannot change SQL.
function sqlValue(value) {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value === 'string') return "CONVERT(X'" + Buffer.from(value, 'utf8').toString('hex') + "' USING utf8mb4)";
    throw new TypeError('Unsupported SQL value');
}

const ERROR_MESSAGES = {
    READER_NOT_FOUND: [404, 'Читатель не найден.'],
    BOOK_NOT_FOUND: [404, 'Книга не найдена.'],
    LOAN_NOT_FOUND: [404, 'У читателя нет такой книги.'],
    DUPLICATE_LOAN: [409, 'Невозможно добавить книгу: у читателя уже есть такой экземпляр.'],
    LOAN_LIMIT: [409, 'Невозможно добавить книгу: достигнут лимит в ' + LIMIT + ' книг.'],
    OUT_OF_STOCK: [409, 'Невозможно выдать книгу: нет свободных экземпляров.'],
    TOTAL_BELOW_LOANS: [409, 'Общее количество не может быть меньше количества выданных экземпляров.'],
    BOOK_HAS_LOANS: [409, 'Невозможно удалить книгу, пока её экземпляры выданы читателям.'],
    CATALOG_DUPLICATE: [409, 'Книга с таким автором и названием уже есть в каталоге.'],
    SAME_READER: [400, 'Выберите другого читателя.'],
    DB_BUSY: [503, 'База данных занята. Повторите операцию.']
};

class DbError extends Error {
    constructor(code, message, status = 503) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

function createDatabase(config = loadConfig()) {
    let initialization;
    function run(sql, useDatabase = true) {
        return new Promise((resolve, reject) => {
            const args = [
                '--no-defaults', '--protocol=TCP', '--host=' + config.host,
                '--port=' + config.port, '--user=' + config.user,
                '--connect-timeout=5', '--default-character-set=utf8mb4',
                '--batch', '--raw', '--skip-column-names', '--get-server-public-key'
            ];
            if (useDatabase) args.push('--database=' + config.name);
            const env = { ...process.env };
            if (config.password) env.MYSQL_PWD = config.password;
            else delete env.MYSQL_PWD;
            // No shell, no password in command-line arguments, no npm dependency.
            const child = spawn(config.client, args, { env, windowsHide: true });
            let stdout = '';
            let stderr = '';
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', chunk => { stdout += chunk; });
            child.stderr.on('data', chunk => { stderr += chunk; });
            child.stdin.on('error', () => {});
            const timer = setTimeout(() => {
                child.kill();
                reject(new DbError('DB_TIMEOUT', 'MySQL не ответил вовремя. Проверьте подключение.'));
            }, 20000);
            child.on('error', error => {
                clearTimeout(timer);
                console.error('MySQL client:', error.message);
                reject(new DbError('DB_CLIENT', 'Не найден клиент MySQL. Проверьте MYSQL_CLIENT в .env.'));
            });
            child.on('close', code => {
                clearTimeout(timer);
                if (code === 0) return resolve(stdout.trim());
                const errorToken = stderr.match(/\b(45000)\b[^\r\n]*?:\s*([A-Z_]+)/)?.[2];
                if (ERROR_MESSAGES[errorToken]) {
                    const [status, message] = ERROR_MESSAGES[errorToken];
                    return reject(new DbError(errorToken, message, status));
                }
                console.error('MySQL:', stderr.trim());
                if (/Access denied|ERROR 1045/i.test(stderr)) {
                    return reject(new DbError('DB_AUTH', 'MySQL отклонил подключение. Проверьте DB_USER и DB_PASSWORD в .env.'));
                }
                if (/ERROR 2003[^\r\n]*\(10013\)|\bEACCES\b/i.test(stderr)) {
                    return reject(new DbError('DB_NETWORK_ACCESS', 'Системой запрещено сетевое подключение к MySQL. Запустите проверку из обычного PowerShell Windows.'));
                }
                reject(new DbError('DB_UNAVAILABLE', 'Не удалось выполнить запрос к MySQL. Проверьте службу, порт и настройки .env.'));
            });
            child.stdin.end(sql + '\n', 'utf8');
        });
    }

    function initialize() {
        if (!initialization) {
            initialization = (async () => {
                await run('CREATE DATABASE IF NOT EXISTS `' + config.name + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;', false);
                await run(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
            })().catch(error => {
                initialization = undefined;
                throw error;
            });
        }
        return initialization;
    }

    const stateSQL = `
SELECT JSON_OBJECT(
  'limit', ${LIMIT},
  'readers', COALESCE(
    (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', r.id, 'fullName', r.full_name,
      'loans', COALESCE((SELECT JSON_ARRAYAGG(JSON_OBJECT(
        'bookId', b.id, 'title', b.title, 'author', b.author,
        'issuedAt', DATE_FORMAT(l.issued_at, '%Y-%m-%dT%H:%i:%s')))
        FROM loans l JOIN books b ON b.id = l.book_id WHERE l.reader_id = r.id), JSON_ARRAY())
    )) FROM readers r), JSON_ARRAY()),
  'books', COALESCE(
    (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', b.id, 'author', b.author, 'title', b.title,
      'total', b.total, 'issued', (SELECT COUNT(*) FROM loans l WHERE l.book_id = b.id),
      'available', b.total - (SELECT COUNT(*) FROM loans l WHERE l.book_id = b.id)
    )) FROM books b), JSON_ARRAY())
);
`;

    async function state() {
        await initialize();
        const result = JSON.parse(await run(stateSQL));
        result.readers.sort((a, b) => a.fullName.localeCompare(b.fullName, 'ru'));
        result.books.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
        for (const reader of result.readers) reader.loans.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
        return result;
    }

    async function mutate(action, data = {}) {
        await initialize();
        const parameters = [action, data.readerId, data.targetId, data.bookId,
            data.fullName, data.author, data.title, data.total, LIMIT];
        const result = JSON.parse(await run('CALL library_mutate(' + parameters.map(sqlValue).join(', ') + ');'));
        return { id: action.startsWith('book_') || ['issue', 'return', 'transfer'].includes(action) ? Number(result.id) : result.id };
    }

    return { initialize, state, mutate };
}

module.exports = { createDatabase, loadConfig, sqlValue, DbError, LIMIT };

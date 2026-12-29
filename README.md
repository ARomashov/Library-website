# Библиотека - кабинет библиотекаря

Клиент-серверное веб-приложение для учёта выдачи книг на дом.

## Запуск в Windows

1. Убедитесь, что запущена служба MySQL.
2. Откройте PowerShell в папке проекта. Если файла `.env` нет, создайте его из примера:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```

   Укажите настройки MySQL: `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`. Имя создаваемой базы по умолчанию - `library`.
   Если MySQL установлен в месте, отличном от стандартного (C:\Program Files\MySQL\MySQL Server\bin\mysql.exe), также укажите полный путь к `mysql.exe` в параметре `MYSQL_CLIENT` (без кавычек, если не нужны).
3. Проверьте подключение и создайте БД:

   ```powershell
   node server.js --check-db
   ```

4. Запустите приложение командой:

   ```powershell
   node server.js
   ```


5. Откройте в браузере **http://127.0.0.1:3000**. Для остановки нажмите Ctrl+C.

Требуется Node.js 20.12+ и MySQL 8.4 (поддержка SQL-процедур MySQL 8.0.29+).
Устанавливать npm-пакеты не требуется.


## REST-like API

| Метод | URL | Данные (JSON) / назначение |
|---|---|---|
| GET | /api/state | Читатели с выдачами, книги и остатки |
| GET | /api/readers | Список читателей |
| GET | /api/readers/:id | Один читатель |
| POST | /api/readers | `{"fullName":"Иванов Иван Иванович"}` |
| PUT | /api/readers/:id | `{"fullName":"Новое ФИО"}` |
| DELETE | /api/readers/:id | Удалить читателя |
| GET | /api/books | Список книг |
| GET | /api/books/:id | Одна книга |
| POST | /api/books | `{"author":"Автор","title":"Название","total":3}` |
| PUT | /api/books/:id | Те же поля |
| DELETE | /api/books/:id | Удалить книгу |
| GET | /api/readers/:id/loans | Книги читателя |
| POST | /api/readers/:id/loans | `{"bookId":1}` - выдача |
| DELETE | /api/readers/:id/loans/:bookId | Возврат |
| PATCH | /api/readers/:id/loans/:bookId | `{"readerId":"R-1002"}` - передача |

Успешное создание: HTTP 201; остальные успешные операции: 200.
Ошибки: 400 (валидация), 404 (объект не найден), 409 (ограничение выдачи или фонда),
503 (проблема подключения к MySQL). Тело ошибки: `{"code":"...","message":"..."}`.

## База данных

Таблицы `readers` и `books` связаны через `loans` (многие ко многим).
Составной первичный ключ `(reader_id, book_id)` предотвращает дубликаты выдач.
Для этого приложения используются только три таблицы: `readers`, `books` и `loans`.


Сервер создаёт базу и таблицы при первом подключении, не удаляет существующие записи.
Лимит управляется константой `LIMIT` в `db/index.js`. 

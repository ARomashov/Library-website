-- Seed the catalog only when the application tables do not exist yet.
SET @first_install = NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name IN ('readers', 'books', 'loans')
);

CREATE TABLE IF NOT EXISTS readers (
    id VARCHAR(32) PRIMARY KEY,
    full_name VARCHAR(200) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS books (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    author VARCHAR(200) NOT NULL,
    title VARCHAR(200) NOT NULL,
    total INT UNSIGNED NOT NULL,
    UNIQUE KEY uq_book (author, title),
    CONSTRAINT chk_total CHECK (total <= 1000000)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS loans (
    reader_id VARCHAR(32) NOT NULL,
    book_id INT UNSIGNED NOT NULL,
    issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (reader_id, book_id),
    KEY idx_loans_book (book_id),
    CONSTRAINT fk_reader FOREIGN KEY (reader_id) REFERENCES readers(id) ON DELETE CASCADE,
    CONSTRAINT fk_book FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Replace old routine definitions when upgrading an existing installation.
DROP PROCEDURE IF EXISTS library_seed;
DROP PROCEDURE IF EXISTS library_mutate;

DELIMITER $$
CREATE PROCEDURE library_seed(IN p_first_install TINYINT)
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    IF p_first_install = 1 THEN
        INSERT INTO books (author, title, total) VALUES
            ('Александр Пушкин', 'Евгений Онегин', 5),
            ('Фёдор Достоевский', 'Преступление и наказание', 4),
            ('Лев Толстой', 'Война и мир', 3),
            ('Михаил Булгаков', 'Мастер и Маргарита', 3),
            ('Антон Чехов', 'Вишнёвый сад', 2),
            ('Иван Тургенев', 'Отцы и дети', 4),
            ('Николай Гоголь', 'Мёртвые души', 2),
            ('Михаил Лермонтов', 'Герой нашего времени', 3);
        INSERT INTO readers (id, full_name) VALUES
            ('R-1001', 'Александрова Мария Сергеевна'),
            ('R-1002', 'Иванов Дмитрий Олегович'),
            ('R-1003', 'Кузнецова Анна Викторовна'),
            ('R-1004', 'Смирнов Алексей Игоревич');
        INSERT INTO loans (reader_id, book_id)
            SELECT 'R-1001', id FROM books WHERE title IN ('Евгений Онегин', 'Мастер и Маргарита');
        INSERT INTO loans (reader_id, book_id)
            SELECT 'R-1002', id FROM books WHERE title = 'Преступление и наказание';
    END IF;
    COMMIT;
END$$

CREATE PROCEDURE library_mutate(
    IN p_action VARCHAR(24),
    IN p_reader VARCHAR(32),
    IN p_target VARCHAR(32),
    IN p_book INT UNSIGNED,
    IN p_name VARCHAR(200),
    IN p_author VARCHAR(200),
    IN p_title VARCHAR(200),
    IN p_total INT UNSIGNED,
    IN p_limit INT UNSIGNED
)
BEGIN
    DECLARE v_lock_name VARCHAR(64);
    DECLARE v_id VARCHAR(32) DEFAULT NULL;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        DO RELEASE_LOCK(v_lock_name);
        RESIGNAL;
    END;

    -- A named MySQL lock needs no auxiliary table and protects against
    -- overlapping requests (for example, two tabs of the same librarian).
    SET v_lock_name = SHA2(CONCAT(DATABASE(), ':library_write'), 256);
    IF COALESCE(GET_LOCK(v_lock_name, 10), 0) <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'DB_BUSY';
    END IF;
    START TRANSACTION;

    IF p_action IN ('reader_update', 'reader_delete', 'issue', 'return', 'transfer')
        AND NOT EXISTS (SELECT 1 FROM readers WHERE id = p_reader) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'READER_NOT_FOUND';
    END IF;
    IF p_action IN ('book_update', 'book_delete', 'issue', 'return', 'transfer')
        AND NOT EXISTS (SELECT 1 FROM books WHERE id = p_book) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BOOK_NOT_FOUND';
    END IF;

    CASE p_action
        WHEN 'reader_create' THEN
            INSERT INTO readers (id, full_name) VALUES (p_reader, p_name);
            SET v_id = p_reader;
        WHEN 'reader_update' THEN
            UPDATE readers SET full_name = p_name WHERE id = p_reader;
            SET v_id = p_reader;
        WHEN 'reader_delete' THEN
            -- Cascading loan deletion returns all copies to the library.
            DELETE FROM readers WHERE id = p_reader;
            SET v_id = p_reader;
        WHEN 'book_create' THEN
            IF EXISTS (SELECT 1 FROM books WHERE author = p_author AND title = p_title) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CATALOG_DUPLICATE';
            END IF;
            INSERT INTO books (author, title, total) VALUES (p_author, p_title, p_total);
            SET v_id = LAST_INSERT_ID();
        WHEN 'book_update' THEN
            IF EXISTS (SELECT 1 FROM books WHERE author = p_author AND title = p_title AND id <> p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CATALOG_DUPLICATE';
            END IF;
            IF p_total < (SELECT COUNT(*) FROM loans WHERE book_id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'TOTAL_BELOW_LOANS';
            END IF;
            UPDATE books SET author = p_author, title = p_title, total = p_total WHERE id = p_book;
            SET v_id = p_book;
        WHEN 'book_delete' THEN
            IF EXISTS (SELECT 1 FROM loans WHERE book_id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BOOK_HAS_LOANS';
            END IF;
            DELETE FROM books WHERE id = p_book;
            SET v_id = p_book;
        WHEN 'issue' THEN
            IF EXISTS (SELECT 1 FROM loans WHERE reader_id = p_reader AND book_id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'DUPLICATE_LOAN';
            END IF;
            IF (SELECT COUNT(*) FROM loans WHERE reader_id = p_reader) >= p_limit THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'LOAN_LIMIT';
            END IF;
            IF (SELECT COUNT(*) FROM loans WHERE book_id = p_book) >= (SELECT total FROM books WHERE id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'OUT_OF_STOCK';
            END IF;
            INSERT INTO loans (reader_id, book_id) VALUES (p_reader, p_book);
            SET v_id = p_book;
        WHEN 'return' THEN
            IF NOT EXISTS (SELECT 1 FROM loans WHERE reader_id = p_reader AND book_id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'LOAN_NOT_FOUND';
            END IF;
            DELETE FROM loans WHERE reader_id = p_reader AND book_id = p_book;
            SET v_id = p_book;
        WHEN 'transfer' THEN
            IF NOT EXISTS (SELECT 1 FROM loans WHERE reader_id = p_reader AND book_id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'LOAN_NOT_FOUND';
            END IF;
            IF p_reader = p_target THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'SAME_READER';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM readers WHERE id = p_target) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'READER_NOT_FOUND';
            END IF;
            IF EXISTS (SELECT 1 FROM loans WHERE reader_id = p_target AND book_id = p_book) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'DUPLICATE_LOAN';
            END IF;
            IF (SELECT COUNT(*) FROM loans WHERE reader_id = p_target) >= p_limit THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'LOAN_LIMIT';
            END IF;
            UPDATE loans SET reader_id = p_target WHERE reader_id = p_reader AND book_id = p_book;
            SET v_id = p_book;
        ELSE
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'UNKNOWN_ACTION';
    END CASE;
    COMMIT;
    DO RELEASE_LOCK(v_lock_name);
    SELECT JSON_OBJECT('id', v_id);
END$$
DELIMITER ;

CALL library_seed(@first_install);
DROP PROCEDURE library_seed;

-- One-time cleanup for databases created by previous versions.
DROP TABLE IF EXISTS app_state;

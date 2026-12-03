CREATE TABLE IF NOT EXISTS sales.release_head (
 singleton TINYINT PRIMARY KEY CHECK(singleton=1), revision VARCHAR(191) NOT NULL
);
CREATE TABLE IF NOT EXISTS sales.release_pending (
 seq BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, previous_revision VARCHAR(191) NOT NULL,
 revision VARCHAR(191) NOT NULL UNIQUE, months JSON NOT NULL, delivered_at DATETIME(6)
);
DELIMITER //
CREATE PROCEDURE sales.enqueue_release(IN prior_id VARCHAR(191), IN next_id VARCHAR(191), IN periods JSON)
SQL SECURITY INVOKER
BEGIN
 IF prior_id IS NULL OR next_id IS NULL OR prior_id='' OR next_id='' OR prior_id=next_id OR periods IS NULL
 OR JSON_TYPE(periods)<>'ARRAY' OR JSON_LENGTH(periods)=0 OR EXISTS (
 SELECT 1 FROM JSON_TABLE(periods,'$[*]' COLUMNS(m VARCHAR(32) PATH '$')) p
 WHERE m IS NULL OR NOT (m REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$' OR (m='all' AND JSON_LENGTH(periods)=1))
 ) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='invalid sales release'; END IF;
 INSERT INTO sales.release_head VALUES(1,prior_id) ON DUPLICATE KEY UPDATE singleton=1;
 UPDATE sales.release_head SET revision=next_id WHERE singleton=1 AND revision=prior_id;
 IF ROW_COUNT()<>1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='stale sales release'; END IF;
 INSERT INTO sales.release_pending(previous_revision,revision,months) VALUES(prior_id,next_id,periods);
END//
DELIMITER ;

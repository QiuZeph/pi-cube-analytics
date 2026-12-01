CREATE TABLE IF NOT EXISTS catalog_release (
  release_id VARCHAR(96) PRIMARY KEY,
  base_generation BIGINT UNSIGNED NOT NULL,
  source_version VARCHAR(255) NOT NULL,
  digest CHAR(64) NOT NULL,
  catalog_header JSON NOT NULL,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS catalog_release_member (
  release_id VARCHAR(96) NOT NULL,
  kind ENUM('metric','dimension') NOT NULL,
  business_id VARCHAR(255) NOT NULL,
  ordinal INT UNSIGNED NOT NULL,
  document JSON NOT NULL,
  PRIMARY KEY (release_id, kind, business_id),
  UNIQUE (release_id, kind, ordinal),
  FOREIGN KEY (release_id) REFERENCES catalog_release(release_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS catalog_release_value (
  release_id VARCHAR(96) NOT NULL,
  dimension_id VARCHAR(255) NOT NULL,
  value_id VARCHAR(255) NOT NULL,
  label TEXT NOT NULL,
  aliases JSON NOT NULL,
  PRIMARY KEY (release_id, dimension_id, value_id),
  FOREIGN KEY (release_id) REFERENCES catalog_release(release_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS catalog_release_index (
  release_id VARCHAR(96) NOT NULL,
  kind ENUM('elasticsearch','milvus') NOT NULL,
  status ENUM('pending','building','ready','failed') NOT NULL DEFAULT 'pending',
  attempt_id CHAR(36),
  receipt JSON,
  error_message VARCHAR(512),
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (release_id, kind),
  FOREIGN KEY (release_id) REFERENCES catalog_release(release_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS catalog_release_pointer (
  slot TINYINT PRIMARY KEY CHECK (slot=1),
  generation BIGINT UNSIGNED NOT NULL,
  release_id VARCHAR(96),
  FOREIGN KEY (release_id) REFERENCES catalog_release(release_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

INSERT IGNORE INTO catalog_release_pointer(slot, generation, release_id) VALUES (1, 0, NULL);

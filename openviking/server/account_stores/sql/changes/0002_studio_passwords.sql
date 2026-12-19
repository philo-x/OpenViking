-- Apply once before enabling Studio password login on an existing database.
ALTER TABLE `ov_accounts_users`
    ADD COLUMN `password_hash` VARCHAR(255) NULL,
    ADD COLUMN `password_updated_at` DATETIME(6) NULL,
    ADD COLUMN `password_version` BIGINT NOT NULL DEFAULT 0;

-- Apply once after upgrading all writers. Existing credentials stay valid.
ALTER TABLE ov_accounts_credentials
    ADD COLUMN name VARCHAR(64) NULL,
    DROP INDEX uq_ov_accounts_active_credential;

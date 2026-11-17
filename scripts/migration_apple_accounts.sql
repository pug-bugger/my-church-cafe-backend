-- Sign in with Apple (the iOS app; App Store guideline 4.8 requires it
-- alongside Sign in with Google).
--
-- `user_apple_accounts` links an app account to one Apple ID, keyed by the
-- token's `sub` — stable for this app's team, unlike the email, which may be a
-- private relay address the person can turn off. One Apple ID per app account
-- and vice versa (both UNIQUE). `email` is only what Apple reported when the
-- link was made.
--
-- `users.password_hash` becomes nullable (as in migration_google_accounts):
-- an account first created through Apple has no password of its own.
--
-- Safe to run more than once (CREATE TABLE IF NOT EXISTS; MODIFY is
-- idempotent). Restart the backend afterwards: the routes probe for the table
-- once per process.

ALTER TABLE users
    MODIFY COLUMN password_hash VARCHAR(255) NULL;

CREATE TABLE IF NOT EXISTS user_apple_accounts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    apple_sub VARCHAR(255) NOT NULL,
    email VARCHAR(255) NULL,
    linked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_user_apple_accounts_user (user_id),
    UNIQUE KEY uq_user_apple_accounts_sub (apple_sub),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

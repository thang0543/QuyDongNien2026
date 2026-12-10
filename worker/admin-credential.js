// Built-in admin account, stored only as a salted PBKDF2-SHA256 hash of "username\npassword".
// Neither the username nor the password is written anywhere in this repository.
// To change the account: npm run hash-password, then either replace the value below or set the
// Cloudflare secret ADMIN_CREDENTIAL_HASH (the secret wins when set).
export const BUILTIN_ADMIN_CREDENTIAL = 'pbkdf2-sha256.100000.9rmWxm-krjKTjNp07Iu00Q.tWPUaneZAeDZOrB_3eXTAVXWCq6Tn4TZibXLp8DidKY';

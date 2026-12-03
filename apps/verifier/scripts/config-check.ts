// Reports which runtime settings are still missing or placeholder for the configured AUTH_MODE.
// Values are never printed; only names and presence are shown.
import { config } from '../src/server/config.js';

const required: Array<[string, string | undefined, string]> = [
  ['DATABASE_URL', config.DATABASE_URL, 'always'],
  ['BOOK_SOURCE_ROOT', config.BOOK_SOURCE_ROOT, 'server-path ingestion'],
  ['READER_API_BASE_URL', config.READER_API_BASE_URL, 'reader-api ingestion'],
  ['READER_API_TOKEN_ARN', config.READER_API_TOKEN_ARN, 'reader-api ingestion (Secrets Manager ARN)'],
  ['KMS_KEY_ARN', config.KMS_KEY_ARN, 'LCP key encryption'],
  ['OIDC_ISSUER_URL', config.OIDC_ISSUER_URL, 'OIDC SSO'],
  ['OIDC_CLIENT_ID', config.OIDC_CLIENT_ID, 'OIDC SSO'],
  ['OIDC_CLIENT_SECRET_ARN', config.OIDC_CLIENT_SECRET_ARN, 'OIDC SSO (Secrets Manager ARN)'],
  ['OIDC_CALLBACK_URL', config.OIDC_CALLBACK_URL, 'OIDC SSO'],
];
const needsOidc = new Set(['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET_ARN', 'OIDC_CALLBACK_URL']);

console.log(`AUTH_MODE=${config.AUTH_MODE} NODE_ENV=${config.NODE_ENV}`);
if (config.AUTH_MODE === 'development') console.log('WARNING: development auth signs every request in as an admin. Do not deploy with this setting.');
let missing = 0;
for (const [name, value, purpose] of required) {
  const relevant = !needsOidc.has(name) || config.AUTH_MODE === 'oidc';
  const present = Boolean(value && value.trim());
  if (!present && relevant) missing += 1;
  const status = present ? 'set    ' : relevant ? 'MISSING' : 'unused ';
  console.log(`${status} ${name.padEnd(24)} ${purpose}`);
}
console.log(missing === 0 ? 'All required settings for this mode are present.' : `${missing} required setting(s) still missing.`);

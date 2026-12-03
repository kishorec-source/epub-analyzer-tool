import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4001),
  APP_BASE_URL: z.string().url().default('http://localhost:5174'),
  DATABASE_URL: z.string().min(1).default('postgresql://titan:titan@localhost:5432/titan_epub_verifier'),
  AUTH_MODE: z.enum(['development', 'oidc']).default('development'),
  OIDC_ISSUER_URL: z.string().url().optional().or(z.literal('')),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET_ARN: z.string().optional(),
  OIDC_CALLBACK_URL: z.string().url().optional(),
  OIDC_ADMIN_ROLE: z.string().default('admin'),
  OIDC_ROLE_CLAIM: z.string().default('roles'),
  AWS_REGION: z.string().default('us-east-1'),
  LCP_SECRET_PREFIX: z.string().default('titan/verifier/lcp'),
  KMS_KEY_ARN: z.string().optional(),
  READER_API_BASE_URL: z.string().url().optional().or(z.literal('')),
  READER_API_TOKEN_ARN: z.string().optional(),
  BOOK_SOURCE_ROOT: z.string().default('/safe/books'),
  MAX_EPUB_BYTES: z.coerce.number().positive().default(1_073_741_824),
  MAX_ZIP_UNCOMPRESSED_BYTES: z.coerce.number().positive().default(2_147_483_648),
  WORKER_POLL_MS: z.coerce.number().int().min(250).default(3_000),
});

export const config = schema.parse(process.env);
export function assertProductionConfiguration(): void {
  if (config.NODE_ENV !== 'production') return;
  if (config.AUTH_MODE !== 'oidc') throw new Error('AUTH_MODE=oidc is required in production');
  if (!config.OIDC_ISSUER_URL || !config.OIDC_CLIENT_ID || !config.OIDC_CALLBACK_URL) throw new Error('OIDC issuer, client ID, and callback URL are required in production');
}

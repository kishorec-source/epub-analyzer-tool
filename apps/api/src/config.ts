import { z } from 'zod';

const schema = z.object({
  API_PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().default('postgresql://titan:titan@localhost:5432/titan_epub_verifier'),
  APP_BASE_URL: z.string().url().default('http://localhost:3000'),
  AWS_REGION: z.string().default('us-east-1'),
  OIDC_ISSUER_URL: z.string().url().optional().or(z.literal('')),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET_ARN: z.string().optional(),
  READER_API_BASE_URL: z.string().url().default('https://lti-launch.dev-learningally.org/reader-api'),
  READER_API_TOKEN_ARN: z.string().optional(),
  LCP_SECRET_PREFIX: z.string().default('titan-epub-verifier/lcp'),
  KMS_KEY_ARN: z.string().optional(),
  BOOK_SOURCE_ROOT: z.string().default('/safe/book-mount'),
  MAX_EPUB_BYTES: z.coerce.number().default(1_073_741_824),
});

export const config = schema.parse(process.env);

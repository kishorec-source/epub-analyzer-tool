import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { config } from '../config.js';

const client = new SecretsManagerClient({ region: config.AWS_REGION });

export async function readSecret(secretArn: string): Promise<Record<string, unknown>> {
  const result = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
  if (!result.SecretString) throw new Error('Secret has no string value');
  return JSON.parse(result.SecretString) as Record<string, unknown>;
}

export async function getLcpCredentials(bookId: string): Promise<{ licenseKey: string; passphrase: string }> {
  // Reader API is the source of the LCP inputs. The deployed adapter should write/resolve
  // them only through a backend Secrets Manager secret encrypted by the configured KMS key.
  const secret = await readSecret(`${config.LCP_SECRET_PREFIX}/${bookId}`);
  const licenseKey = secret.licenseKey;
  const passphrase = secret.passphrase;
  if (typeof licenseKey !== 'string' || typeof passphrase !== 'string') {
    throw new Error('LCP secret is missing required fields');
  }
  return { licenseKey, passphrase };
}

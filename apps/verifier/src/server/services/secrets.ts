import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { KMSClient, EncryptCommand } from '@aws-sdk/client-kms';
import { config } from '../config.js';

const secrets = new SecretsManagerClient({ region: config.AWS_REGION });
const kms = new KMSClient({ region: config.AWS_REGION });

export async function readSecretJson(arn: string): Promise<Record<string, unknown>> {
  if (!arn) throw new Error('Secret ARN is not configured');
  const response = await secrets.send(new GetSecretValueCommand({ SecretId: arn }));
  if (!response.SecretString) throw new Error('Configured secret has no string value');
  const parsed: unknown = JSON.parse(response.SecretString);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Secret JSON must be an object');
  return parsed as Record<string, unknown>;
}

export async function getReaderApiToken(): Promise<string> {
  const value = await readSecretJson(config.READER_API_TOKEN_ARN ?? '');
  if (typeof value.token !== 'string' || !value.token) throw new Error('Reader API token secret must contain token');
  return value.token;
}

export async function encryptForSecretStorage(material: Uint8Array): Promise<Uint8Array> {
  if (!config.KMS_KEY_ARN) throw new Error('KMS_KEY_ARN is not configured; LCP material cannot be persisted');
  const result = await kms.send(new EncryptCommand({ KeyId: config.KMS_KEY_ARN, Plaintext: material }));
  if (!result.CiphertextBlob) throw new Error('KMS encryption returned no ciphertext');
  return result.CiphertextBlob;
}

export async function loadLcpMaterial(bookId: string): Promise<never> {
  // Intentionally never returns key material. Proprietary LCP decryption belongs in a separately
  // audited backend adapter. This boundary proves secret/KMS wiring without unsafe placeholders.
  await readSecretJson(`${config.LCP_SECRET_PREFIX}/${encodeURIComponent(bookId)}`);
  if (!config.KMS_KEY_ARN) throw new Error('KMS_KEY_ARN is required for LCP key material');
  throw new Error('LCP decryption is not enabled in the MVP');
}

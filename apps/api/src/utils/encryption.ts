/**
 * AES-256-GCM Encryption Utility for WebbiOS
 *
 * Derives a unique encryption key from the deployment's JWT_SECRET
 * using PBKDF2. Each customer deployment has a unique JWT_SECRET,
 * so encryption keys are unique per deployment without extra config.
 *
 * Used to encrypt sensitive data like AI Provider API Keys before
 * storing them in the D1 database.
 */

const PBKDF2_ITERATIONS = 100000;
const ENCRYPTION_SALT = 'webbios-ai-key-v1';
const AES_KEY_LENGTH = 256;
const IV_LENGTH = 12;

/**
 * Derive an AES-256-GCM encryption key from the JWT_SECRET.
 * Uses PBKDF2 with a fixed salt to ensure the same JWT_SECRET
 * always produces the same encryption key.
 *
 * @param jwtSecret - The deployment's JWT_SECRET value
 * @returns A CryptoKey suitable for AES-256-GCM encrypt/decrypt
 */
async function deriveEncryptionKey(jwtSecret: string): Promise<CryptoKey> {
  if (!jwtSecret || typeof jwtSecret !== 'string' || jwtSecret.trim().length < 16) {
    throw new Error('Encryption key derivation failed: JWT_SECRET is missing or too short');
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(jwtSecret),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: new TextEncoder().encode(ENCRYPTION_SALT),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: AES_KEY_LENGTH },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 * Output format: base64(iv[12 bytes] + ciphertext + authTag[16 bytes])
 *
 * @param plaintext - The string to encrypt (e.g., an API Key)
 * @param jwtSecret - The deployment's JWT_SECRET for key derivation
 * @returns Base64-encoded encrypted string
 */
export async function encryptSecret(plaintext: string, jwtSecret: string): Promise<string> {
  const key = await deriveEncryptionKey(jwtSecret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encoded = new TextEncoder().encode(plaintext);

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoded
  );

  // Combine IV + ciphertext into a single buffer
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);

  return uint8ArrayToBase64(combined);
}

/**
 * Decrypt an AES-256-GCM encrypted string.
 *
 * @param encryptedBase64 - Base64-encoded encrypted data (from encryptSecret)
 * @param jwtSecret - The deployment's JWT_SECRET for key derivation
 * @returns The original plaintext string
 * @throws Error if decryption fails (wrong key or corrupted data)
 */
export async function decryptSecret(encryptedBase64: string, jwtSecret: string): Promise<string> {
  const key = await deriveEncryptionKey(jwtSecret);
  const combined = base64ToUint8Array(encryptedBase64);

  const iv = combined.slice(0, IV_LENGTH);
  const ciphertext = combined.slice(IV_LENGTH);

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );

  return new TextDecoder().decode(decrypted);
}

/**
 * Convert a Uint8Array to a Base64 string.
 * Compatible with Cloudflare Workers runtime (no Node.js Buffer).
 */
function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Convert a Base64 string to a Uint8Array.
 * Compatible with Cloudflare Workers runtime (no Node.js Buffer).
 */
function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

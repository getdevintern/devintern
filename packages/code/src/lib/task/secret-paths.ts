/** File names that commonly hold credentials, for work DevIntern commits or shows. */

/** Templates are committed on purpose; anything else under these names is a secret. */
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults)$/i;
const SECRET_FILE =
  /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx)|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.npmrc|\.pypirc|credentials(\.json)?|service-account.*\.json)$/i;

/** Whether `path` (repo-relative) names a file that commonly holds credentials. */
export function isSecretLikePath(path: string): boolean {
  const name = path.split("/").pop() ?? path;
  return SECRET_FILE.test(name) && !ENV_TEMPLATE.test(name);
}

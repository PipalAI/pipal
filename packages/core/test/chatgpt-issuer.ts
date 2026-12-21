import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export async function testIssuer() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const issuer = 'https://auth.openai.com';
  const keys = [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' }];
  const discovery = { issuer, jwks_uri: issuer + '/.well-known/jwks.json' };
  function sign(claims: JWTPayload) {
    const iat = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer, aud: 'issued-client', sub: 'account-subject', email: 'alice@example.org', iat, exp: iat + 120, ...claims
    }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(privateKey);
  }
  return { sign, discovery, keys };
}

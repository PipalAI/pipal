import { randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, getSignedCookie, setCookie, setSignedCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { lit, obj, opt, str, union, type Static } from '@earendil-works/pi-schema';
import { cookieName, sessionSeconds, type sessions } from './auth.ts';
import { codeDigest, type PasskeyStore } from './passkey-store.ts';
import { body, boundedText, compileRequest } from './request.ts';

const flowCookie = 'pipal_passkey';
const loadWebAuthn = () => import('@simplewebauthn/server');
const flowSeconds = 120;
const maxFlows = 128;
const maxVerifications = 8;
const id = str({ format: 'base64url', minLength: 1, maxLength: 4096 });
const name = boundedText(1, 80, true);
const emptyBody = compileRequest(obj({}));
const enroll = compileRequest(obj({ code: str({ pattern: '^[\\w-]{43}$' }), name }));
const changeFields = union([obj({ name }), obj({ remove: id })]);
const changeKey = compileRequest(changeFields);
const encoded = str({ format: 'base64url', minLength: 1 });
const credential = {
  id, rawId: id, type: lit('public-key'), clientExtensionResults: obj({}, { open: true })
};
const assertion = compileRequest(obj({
  ...credential,
  response: obj({ clientDataJSON: encoded, authenticatorData: encoded, signature: encoded, userHandle: opt(id) }, { open: true })
}, { open: true }));
const registration = compileRequest(obj({
  ...credential,
  response: obj({ clientDataJSON: encoded, attestationObject: encoded }, { open: true })
}, { open: true }));

const publicPosts = new Set([
  '/api/v1/session/passkey/options', '/api/v1/session/passkey/verify',
  '/api/v1/session/passkey/enroll/options', '/api/v1/session/passkey/enroll/verify'
]);
export const isPublicPasskeyPost = (path: string) => publicPosts.has(path);

type Grant = NonNullable<PasskeyStore['grant']>;
type Purpose =
  | { kind: 'sign-in' }
  | { kind: 'enroll'; grant: Grant; name: string }
  | { kind: 'change'; owner: AbortSignal; change: Static<typeof changeFields> }
  | { kind: 'add'; owner: AbortSignal; confirmedKey: string; name: string };
type Flow = Purpose & { challenge: string; expires: number; epoch: number };

export function mountPasskeys(api: Hono, store: PasskeyStore, auth: ReturnType<typeof sessions>, session: (c: Context) => AbortSignal,
  cookieOptions: { httpOnly: boolean; secure: boolean; sameSite: 'Strict'; path: string }) {
  const { origin, rpID, userID } = store;
  const userHandle = Buffer.from(userID).toString('base64url');
  const flows = new Map<string, Flow>();
  // Anonymous options consume no server-side slots. Only successful assertions need replay protection.
  const signingKey = randomBytes(32).toString('base64url');
  const usedChallenges = new Map<string, number>();
  let epoch = 0;
  let verifying = 0;

  function activeGrant() {
    const grant = store.grant;
    if (grant && grant.expires > Date.now()) return grant;
  }

  function begin(c: Context, purpose: Exclude<Purpose, { kind: 'sign-in' }>, challenge: string) {
    const now = Date.now();
    flows.delete(getCookie(c, flowCookie) ?? '');
    for (const [key, flow] of flows) {
      if (flow.expires <= now || ('owner' in flow && flow.owner.aborted)) flows.delete(key);
    }
    if (flows.size >= maxFlows) throw new HTTPException(429, { message: 'Too many passkey requests. Try again shortly.' });
    const key = randomBytes(32).toString('base64url');
    flows.set(key, { ...purpose, challenge, epoch, expires: now + flowSeconds * 1000 });
    setCookie(c, flowCookie, key, { ...cookieOptions, maxAge: flowSeconds });
  }

  function expired(): never {
    throw new HTTPException(403, { message: 'This passkey request expired. Start again.' });
  }

  function check(c: Context, flow: Flow) {
    if (flow.kind === 'sign-in' && usedChallenges.has(flow.challenge)) expired();
    if (flow.epoch !== epoch || flow.expires <= Date.now()) expired();
    if ('owner' in flow && flow.owner !== session(c)) expired();
    if (flow.kind === 'enroll' && flow.grant !== activeGrant()) expired();
    if (flow.kind === 'add' && !store.get(flow.confirmedKey)) expired();
  }

  function take(c: Context) {
    const key = getCookie(c, flowCookie) ?? '';
    const flow = flows.get(key);
    flows.delete(key);
    if (!flow) expired();
    check(c, flow);
    return flow;
  }

  function rejected(): never {
    throw new HTTPException(403, { message: 'Could not verify this passkey. Try again.' });
  }

  async function verify<T>(run: () => Promise<T>) {
    if (verifying >= maxVerifications) throw new HTTPException(429, { message: 'Too many passkey requests. Try again shortly.' });
    verifying++;
    try { return await run(); }
    catch { return rejected(); }
    finally { verifying--; }
  }

  async function verifyAssertion(c: Context, flow: Flow, input: AuthenticationResponseJSON) {
    const { id, rawId, type, response: { clientDataJSON, authenticatorData, signature, userHandle: handle } } = input;
    const key = store.get(id);
    if (!key || handle !== userHandle) rejected();
    const response = { id, rawId, type, response: { clientDataJSON, authenticatorData, signature, userHandle: handle }, clientExtensionResults: {} };
    const result = await verify(async () => (await loadWebAuthn()).verifyAuthenticationResponse({
      response, credential: key, expectedChallenge: flow.challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true
    }));
    check(c, flow);
    if (!result.verified || !store.updateCounter(key, result.authenticationInfo.newCounter)) rejected();
    return key.id;
  }

  const authenticationOptions = async () => (await loadWebAuthn()).generateAuthenticationOptions({
    rpID, allowCredentials: [], userVerification: 'required', timeout: flowSeconds * 1000
  });
  const registrationOptions = async () => (await loadWebAuthn()).generateRegistrationOptions({
    rpName: 'Pipal', rpID, userID, userName: 'Pipal workspace',
    attestationType: 'none', timeout: flowSeconds * 1000,
    excludeCredentials: store.list().map(key => ({ id: key.id })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
  });

  function signIn(c: Context, credential: string) {
    auth.end(getCookie(c, cookieName));
    setCookie(c, cookieName, auth.issue(credential), { ...cookieOptions, maxAge: sessionSeconds });
    return c.json({ ok: true });
  }

  api.get('/access', c => c.json({
    mode: 'passkey', setup: store.count() === 0, recovery: activeGrant()?.kind === 'recovery'
  }));
  api.post('/session/passkey/options', async c => {
    await body(c, emptyBody);
    if (!store.count()) throw new HTTPException(409, { message: 'Set up a passkey first.' });
    const options = await authenticationOptions();
    const expires = Date.now() + flowSeconds * 1000;
    await setSignedCookie(c, flowCookie, [options.challenge, expires, epoch].join(':'), signingKey,
      { ...cookieOptions, maxAge: flowSeconds });
    return c.json(options);
  });
  api.post('/session/passkey/verify', async c => {
    const response = await body(c, assertion);
    const signed = await getSignedCookie(c, signingKey, flowCookie);
    if (!signed) expired();
    const [challenge, expires, issuedEpoch] = signed.split(':');
    const flow: Flow = { kind: 'sign-in', challenge, expires: Number(expires), epoch: Number(issuedEpoch) };
    check(c, flow);
    const key = await verifyAssertion(c, flow, response);
    check(c, flow);
    if (!store.get(key)) rejected();
    for (const [challenge, expires] of usedChallenges) {
      if (expires <= Date.now()) usedChallenges.delete(challenge);
    }
    usedChallenges.set(flow.challenge, flow.expires);
    return signIn(c, key);
  });
  api.post('/session/passkey/enroll/options', async c => {
    const { code, name } = await body(c, enroll);
    const grant = activeGrant();
    if (!grant || !timingSafeEqual(grant.digest, codeDigest(code))) {
      throw new HTTPException(403, { message: 'Invalid or expired code. Get a fresh code from the Pipal host.' });
    }
    const options = await registrationOptions();
    if (grant !== activeGrant()) expired();
    begin(c, { kind: 'enroll', grant, name: name.trim() }, options.challenge);
    return c.json(options);
  });
  api.post('/session/passkey/enroll/verify', async c => {
    const response = await body(c, registration);
    const flow = take(c);
    if (flow.kind !== 'enroll') expired();
    return signIn(c, await saveRegistration(c, flow, response));
  });
  api.get('/passkeys', c => c.json(store.list()));
  api.post('/passkeys/change/options', async c => {
    const fields = await body(c, changeKey);
    const change = 'name' in fields ? { name: fields.name.trim() } : fields;
    const owner = session(c);
    if ('remove' in change) checkRemoval(change.remove);
    const options = await authenticationOptions();
    begin(c, { kind: 'change', owner, change }, options.challenge);
    return c.json(options);
  });
  api.post('/passkeys/change/verify', async c => {
    const response = await body(c, assertion);
    const flow = take(c);
    if (flow.kind !== 'change') expired();
    const confirmedKey = await verifyAssertion(c, flow, response);
    if ('remove' in flow.change) {
      check(c, flow);
      if (!store.get(confirmedKey)) rejected();
      const target = flow.change.remove;
      checkRemoval(target);
      if (!store.remove(target)) rejected();
      auth.revoke(target);
      if (flow.owner.aborted) deleteCookie(c, cookieName, cookieOptions);
      return c.json({ signedOut: flow.owner.aborted });
    }
    const options = await registrationOptions();
    check(c, flow);
    if (!store.get(confirmedKey)) rejected();
    begin(c, { kind: 'add', owner: flow.owner, confirmedKey, name: flow.change.name }, options.challenge);
    return c.json({ options });
  });
  api.post('/passkeys/add/verify', async c => {
    const response = await body(c, registration);
    const flow = take(c);
    if (flow.kind !== 'add') expired();
    await saveRegistration(c, flow, response);
    return c.json({ ok: true });
  });

  async function saveRegistration(c: Context, flow: Flow & { name: string }, input: RegistrationResponseJSON) {
    const { id, rawId, type, response: { clientDataJSON, attestationObject } } = input;
    const response = { id, rawId, type, response: { clientDataJSON, attestationObject }, clientExtensionResults: {} };
    const result = await verify(async () => (await loadWebAuthn()).verifyRegistrationResponse({
      response, expectedChallenge: flow.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true
    }));
    check(c, flow);
    if (!result.verified) rejected();
    const key = result.registrationInfo.credential;
    if (!store.add({ ...key, name: flow.name })) throw new HTTPException(409, { message: 'This passkey is already registered.' });
    if (flow.kind === 'enroll') {
      // Claim the grant in the same turn as the insert, before another verification can finish.
      store.grant = undefined;
      if (flow.grant.kind === 'recovery') {
        epoch++;
        flows.clear();
        auth.revoke();
      }
      try { rmSync(flow.grant.path, { force: true }); }
      catch { console.error(JSON.stringify({ event: 'passkey_code_cleanup_failed' })); }
    }
    return key.id;
  }

  function checkRemoval(id: string) {
    if (!store.get(id)) throw new HTTPException(404, { message: 'Passkey not found.' });
    if (store.count() <= 1) throw new HTTPException(409, { message: 'Add a backup passkey before removing this one.' });
  }
}

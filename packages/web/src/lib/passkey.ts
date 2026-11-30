import { WebAuthnError } from '@simplewebauthn/browser';
import { ApiError } from './api';

export type AccessMode = { mode: 'token' } | { mode: 'passkey'; setup: boolean; recovery: boolean };

export function passkeyError(error: unknown) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof WebAuthnError) {
    if (error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return 'This passkey is already registered.';
    if (error.code === 'ERROR_INVALID_RP_ID' || error.code === 'ERROR_INVALID_DOMAIN') return 'Open Pipal at its configured sign-in address.';
    if (error.code === 'ERROR_CEREMONY_ABORTED' || (error.cause instanceof Error && error.cause.name === 'NotAllowedError')) {
      return 'The passkey prompt was canceled or timed out.';
    }
  }
  return 'Could not use a passkey. Try again or choose another passkey.';
}

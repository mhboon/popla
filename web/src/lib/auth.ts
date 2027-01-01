import { CognitoAuth, UserAlreadyAuthenticatedException, type JWT } from 'amazon-cognito-identity-js';
import { config } from './config';

const auth = new CognitoAuth({
  userPoolId: config.userPoolId,
  clientId: config.userPoolClientId,
});

export interface Session {
  idToken: JWT;
}

export type LoginResult =
  | { type: 'success'; session: Session }
  // Reachable when an admin issues a temporary password — in-app via
  // resetParticipantPassword, or `aws cognito-idp admin-set-user-password`
  // (no `--permanent`) from the AWS CLI. This is how everyone gets their
  // first password, and how a forgotten one is replaced. Cognito puts
  // the user in FORCE_CHANGE_PASSWORD and rejects
  // the temp password for anything but completing this challenge; doing
  // so both signs the user in and sets it as their new real password.
  // See ARCHITECTURE.md's Auth section.
  | { type: 'newPasswordRequired'; completeNewPassword: (newPassword: string) => Promise<Session> };

/**
 * Username+password login (USER_SRP_AUTH) — the only sign-in flow. A
 * first password, or a replacement for a forgotten one, is always an
 * admin-issued temporary password, which surfaces as the
 * 'newPasswordRequired' branch below.
 */
export async function login(username: string, password: string): Promise<LoginResult> {
  let result;
  try {
    result = await auth.signIn({ username, password });
  } catch (err) {
    // A session is still stored, e.g. it couldn't be refreshed while offline.
    if (!(err instanceof UserAlreadyAuthenticatedException)) throw err;
    await auth.signOut();
    result = await auth.signIn({ username, password });
  }
  if (result.isSignedIn) return { type: 'success', session: await requireSession() };
  if (result.nextStep.signInStep !== 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') {
    throw new Error('This account cannot sign in here. Ask an admin for a temporary password.');
  }
  return {
    type: 'newPasswordRequired',
    completeNewPassword: async (newPassword) => {
      const confirmed = await auth.confirmSignIn({ challengeResponse: newPassword });
      if (!confirmed.isSignedIn) throw new Error('Could not finish signing in.');
      return requireSession();
    },
  };
}

/** Changes the signed-in user's own password; Cognito checks the old one. */
export function changePassword(oldPassword: string, newPassword: string): Promise<void> {
  return auth.updatePassword({ oldPassword, newPassword });
}

/** Clears the stored session and revokes its refresh token. */
export function logout(): void {
  void auth.signOut();
}

/** The stored session, refreshed if it is about to expire. Null when signed out. */
export async function getCurrentSession(): Promise<Session | null> {
  const { tokens } = await auth.fetchAuthSession();
  return tokens?.idToken ? { idToken: tokens.idToken } : null;
}

/** Exchanges the refresh token now, even if the cached tokens look valid. */
export async function forceRefreshSession(): Promise<Session | null> {
  const { tokens } = await auth.fetchAuthSession({ forceRefresh: true });
  return tokens?.idToken ? { idToken: tokens.idToken } : null;
}

async function requireSession(): Promise<Session> {
  const session = await getCurrentSession();
  if (!session) throw new Error('Sign-in failed.');
  return session;
}

export interface AuthenticatedUser {
  username: string;
  idToken: string;
  isAdmin: boolean;
}

export function toAuthenticatedUser(session: Session): AuthenticatedUser {
  const idToken = session.idToken;
  const groups = (idToken.payload['cognito:groups'] as string[] | undefined) ?? [];
  return {
    username: idToken.payload['cognito:username'] as string,
    idToken: idToken.toString(),
    isAdmin: groups.includes('Admins'),
  };
}

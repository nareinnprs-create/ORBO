/**
 * Where a Bot's passkey assertions come from, keyed by Bot.
 *
 * The computer asks; the server answers with a signed assertion over the challenge (the server is
 * where the owner's credential lives). A computer with no proxy configured answers `null`, which the
 * page sees as a refused passkey rather than a silent hang. Kept as a small registry so the handler
 * and its test share one implementation.
 */
export type PasskeyRequest = {
  botId: string;
  origin: string;
  publicKey: {
    challenge: string;
    rpId?: string;
    allowCredentials?: { id: string }[];
    timeout?: number;
    userVerification?: string;
  };
};

export type PasskeyResponder = (
  request: PasskeyRequest,
) => Promise<Record<string, unknown> | null>;

let responder: PasskeyResponder | null = null;

export function setPasskeyResponder(next: PasskeyResponder | null): void {
  responder = next;
}

export function passkeyConfigured(): boolean {
  return responder !== null;
}

export async function requestPasskeyAssertion(
  request: PasskeyRequest,
): Promise<Record<string, unknown> | null> {
  if (!responder) return null;
  return responder(request);
}

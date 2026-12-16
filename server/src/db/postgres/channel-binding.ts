import { TLSSocket } from 'node:tls';
import { Client, type PoolClient } from 'pg';

const authenticatedWithBinding = new WeakSet<Client>();
const plus = 'SCRAM-SHA-256-PLUS';

function bindingRequired() {
  return Object.assign(new Error('PostgreSQL requires verified TLS and SCRAM channel binding.'), {
    code: 'PG_CHANNEL_BINDING_REQUIRED',
  });
}

/** pg 8.23.1 otherwise treats enableChannelBinding as a preference. */
export class ChannelBoundPostgresClient extends Client {
  constructor(config?: ConstructorParameters<typeof Client>[0]) {
    super(config);
    let offeredBinding = false;
    this.connection.on('authenticationSASL', (message: { mechanisms: string[] }) => {
      offeredBinding = message.mechanisms.includes(plus);
      message.mechanisms = offeredBinding ? [plus] : [];
    });
    this.connection.on('authenticationSASLFinal', () => {
      if (offeredBinding) authenticatedWithBinding.add(this);
    });
  }

  // These are protocol handlers dispatched by the pinned pg client.
  _handleAuthCleartextPassword() { this.refuseUnboundAuthentication(); }
  _handleAuthMD5Password() { this.refuseUnboundAuthentication(); }

  private refuseUnboundAuthentication() {
    this.connection.emit('error', bindingRequired());
    this.connection.stream.destroy();
  }
}

export function verifyBoundPostgresClient(client: PoolClient, done: (error?: Error) => void) {
  const stream = client.connection.stream;
  if (!authenticatedWithBinding.has(client) || !(stream instanceof TLSSocket) || !stream.authorized) {
    done(bindingRequired());
    return;
  }
  done();
}

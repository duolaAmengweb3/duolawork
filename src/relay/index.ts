import { RelayServer } from './server.js';

const host = process.env.DUOLAWORK_RELAY_HOST || '127.0.0.1';
const port = Number(process.env.DUOLAWORK_RELAY_PORT || 8790);
const hostToken = (process.env.DUOLAWORK_RELAY_HOST_TOKEN || '').trim();

if (hostToken.length < 16) {
  console.error('DUOLAWORK_RELAY_HOST_TOKEN must be configured (>= 16 characters).');
  process.exit(1);
}

const server = new RelayServer({ hostToken });
const bound = await server.listen(port, host);
console.log(`DuolaWork Relay listening on ${bound.url}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void server.close().finally(() => process.exit(0));
  });
}

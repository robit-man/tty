import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {wakuGateway} from './tty-waku-gateway.mjs';
import {zenohGateway} from './tty-zenoh-gateway.mjs';
import {matrixGateway} from './tty-matrix-gateway.mjs';
import {libp2pGateway} from './tty-libp2p-gateway.mjs';

const factories = {waku:wakuGateway, zenoh:zenohGateway, matrix:matrixGateway, libp2p:libp2pGateway};
const settings = JSON.parse(await readFile(process.argv[2], 'utf8'));
const gateways = [];
async function close() {
  await Promise.allSettled(gateways.map(gateway => gateway.close()));
}
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => { void close(); });
try {
  for (const {type, port, options, optionsFile} of settings) {
    if (!Object.hasOwn(factories, type) || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error('Invalid loopback gateway configuration.');
    }
    const config = optionsFile ? JSON.parse(await readFile(optionsFile, 'utf8')) : options;
    const gateway = await factories[type](config);
    gateways.push(gateway);
    gateway.server.listen(port, '127.0.0.1');
    await once(gateway.server, 'listening');
    console.log(`${type} gateway listening on loopback port ${port}`);
  }
} catch (error) {
  await close();
  throw error;
}

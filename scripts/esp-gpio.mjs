import {readFile} from 'node:fs/promises';
import {wsconnect} from '@nats-io/nats-core';
import {brokerCandidates, brokerRoutes, capabilityToken} from '../shared/tty-broker.mjs';
import {RacingSocket} from '../shared/tty-noise.mjs';

export async function espOptions(env = process.env) {
  if (!env.ESP_TTY_KEY_FILE) throw new Error('Set ESP_TTY_KEY_FILE to a file containing the node’s relay key.');
  const key = (await readFile(env.ESP_TTY_KEY_FILE, 'utf8')).trim();
  const password = env.ESP_TTY_PASSWORD_FILE ?
    (await readFile(env.ESP_TTY_PASSWORD_FILE, 'utf8')).replace(/\r?\n$/, '') : undefined;
  if (password !== undefined && !/^[ -~]{1,205}$/.test(password)) throw new Error('Invalid ESP-TTY room password file.');
  const config = env.ESP_TTY_ROUTES_FILE ?
    JSON.parse(await readFile(env.ESP_TTY_ROUTES_FILE, 'utf8')) :
    JSON.parse((await readFile(new URL('../index.html', import.meta.url), 'utf8'))
      .match(/<script type="application\/json" id="tty-network-config">([^<]+)<\/script>/)[1]);
  return {key, password, routes:env.ESP_TTY_ROUTES_FILE ? config.routes : config.routes.filter(route => route.espOnly)};
}

export class EspGpio {
  constructor({key, password, routes}) {
    this.token = capabilityToken(key);
    this.password = password;
    this.routes = brokerRoutes(routes.map(route => ({...route, espOnly:route.type !== 'relay'})));
    if (!this.routes.length) throw new Error('Configure at least one ESP-TTY route.');
    this.nextId = 0;
  }

  connect() {
    if (this.connection) return this.connection;
    const network = {relay:false, browserRoutes:token => brokerCandidates(this.routes, token, wsconnect)};
    const socket = new RacingSocket('relay.', this.token, false, network);
    const state = {socket, waiting:new Map()};
    this.connection = state;
    let resolve, reject, sentPassword = false;
    state.ready = new Promise((accept, decline) => { resolve = accept; reject = decline; });
    const timer = setTimeout(() => end(new Error('No ESP GPIO response. Check the firmware and provider routes.')), 22000);
    const end = error => {
      clearTimeout(timer);
      if (this.connection === state) this.connection = undefined;
      reject(error);
      for (const waiter of state.waiting.values()) waiter.reject(error);
      socket.close();
    };
    state.end = end;
    socket.onopen = () => socket.send(JSON.stringify({type:'hello',v:1,user:'gpio-agent',gpio:1}));
    socket.onclose = ({secureError} = {}) => end(new Error(secureError || 'ESP-TTY disconnected.'));
    socket.onmessage = ({data}) => {
      if (typeof data !== 'string') return;
      const message = JSON.parse(data);
      if (message.type === 'gpio-ready' && message.v === 1) {
        clearTimeout(timer);
        resolve();
      } else if (message.type === 'gpio-auth') {
        if (message.error || sentPassword || this.password === undefined) {
          end(new Error(message.error || 'This node requires its room password. Set ESP_TTY_PASSWORD_FILE.'));
        } else {
          sentPassword = true;
          socket.send(new TextEncoder().encode(this.password + '\r'));
        }
      } else if (message.type === 'gpio-result' && message.v === 1) {
        const waiting = state.waiting.get(message.id);
        if (message.ok === true) waiting?.resolve(message);
        else waiting?.reject(new Error(message.error || 'ESP GPIO operation failed.'));
      }
    };
    return state;
  }

  async request(op, args = {}) {
    const state = this.connect();
    await state.ready;
    const id = this.nextId = this.nextId % 0xffffffff + 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('No GPIO reply. Check the current pin or profile state before retrying a change.'));
        state.waiting.delete(id);
      }, 8000);
      const complete = callback => value => {
        clearTimeout(timer);
        state.waiting.delete(id);
        callback(value);
      };
      state.waiting.set(id, {resolve:complete(resolve), reject:complete(reject)});
      state.socket.send(JSON.stringify({...args, type:'gpio', v:1, id, op}));
    });
  }

  close() { this.connection?.end(new Error('ESP-TTY connection closed.')); }
}

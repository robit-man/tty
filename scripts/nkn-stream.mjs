import {MultiClient} from 'nkn-sdk';
import {WebSocket} from 'ws';

const maxFrame = 65535;
const maxQueue = 16 * 1024 * 1024;

export function createNknClient(options = {}) {
  return new MultiClient({originalClient:true, numSubClients:2, webrtc:false,
    sessionConfig:{sessionWindowSize:1024 * 1024}, ...options});
}

async function readExactly(session, length) {
  const value = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const part = await session.read(length - offset);
    if (!part?.length) throw new Error('NKN stream closed');
    const data = Buffer.from(part);
    if (data.length > length - offset) throw new Error('Invalid NKN stream read');
    offset += data.copy(value, offset);
  }
  return value;
}

export async function forwardNkn(session, socket) {
  let closed = false, queued = 0, write = Promise.resolve();
  const close = () => {
    if (closed) return;
    closed = true;
    socket.close();
    void session.close().catch(() => {});
  };
  socket.on('close', close);
  socket.on('error', close);
  socket.on('message', (data, binary) => {
    if (closed || !binary || !Buffer.isBuffer(data) || data.length < 17 || data.length > maxFrame ||
        queued + data.length > maxQueue) { close(); return; }
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(data.length);
    queued += data.length;
    if (queued >= 1024 * 1024) socket.pause();
    write = write.then(() => {
      if (!closed) return session.write(Buffer.concat([prefix, data]));
    }).catch(close).finally(() => {
      queued -= data.length;
      if (queued < 256 * 1024 && !closed && socket.readyState === WebSocket.OPEN) socket.resume();
    });
  });
  try {
    while (!closed && socket.readyState === WebSocket.OPEN) {
      const size = (await readExactly(session, 2)).readUInt16BE();
      if (size < 17) throw new Error('Invalid NKN record');
      const frame = await readExactly(session, size);
      if (socket.readyState !== WebSocket.OPEN) break;
      await new Promise((resolve, reject) => socket.send(frame, err => err ? reject(err) : resolve()));
    }
  } finally {
    close();
  }
}

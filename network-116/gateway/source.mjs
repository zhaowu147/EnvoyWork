import { isIPv4, isIPv6, Server, Socket, SocketAddress } from 'node:net';
import { isAbsolute } from 'node:path';
import { fail } from './wire.mjs';

function normalize(value, error) {
  if (typeof value !== 'string' || value.length > 45 || value.includes('%')) fail(error);
  if (isIPv4(value)) return value;
  if (!isIPv6(value)) fail(error);
  const ip = new SocketAddress({ address: value, family: 'ipv6' }).address;
  const mapped = ip.startsWith('::ffff:') && ip.slice(7);
  return mapped && isIPv4(mapped) ? mapped : ip;
}

// The proxy must strip client forwarding headers before setting its own.
// The listener and peer checks keep TCP out even if the option was miswired.
export function mailSource(req, proxySocket) {
  const { socket } = req;
  if (!proxySocket) return normalize(socket.remoteAddress, 'UNAVAILABLE');
  const listener = socket instanceof Socket && socket.server instanceof Server
    && socket.server.address();
  if (typeof listener !== 'string' || !isAbsolute(listener)
      || socket.remoteAddress !== undefined || socket.remotePort !== undefined) fail('UNAVAILABLE');

  const headers = req.headersDistinct;
  const sources = headers['x-envoywork-source'];
  if (sources?.length !== 1 || headers.forwarded || headers['x-real-ip']
      || Object.keys(headers).some(name => name.startsWith('x-forwarded-'))) fail('INVALID_INPUT');
  return normalize(sources[0], 'INVALID_INPUT');
}

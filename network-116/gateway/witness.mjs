// HTTP only. The request names a binding to check, never a destination.
import { toHead } from '../core/index.mjs';
import { parseWitnessRequest } from '../core/witness.mjs';
import { copyFields, origin } from '../core/wire.mjs';
import { fail } from './wire.mjs';

export const headPath = '/v7/head';
export const headBytes = 4096;

export function createHeadReader(directory, site, peer, pair) {
  if (directory?.witness === undefined) return;
  let pin;
  try {
    pin = copyFields(directory.witness, ['node', 'stamp']);
    if (!pair || !origin(pin.node) || pin.node === site || pin.node === peer
        || typeof pin.stamp !== 'string' || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(pin.stamp)) {
      throw new Error();
    }
  } catch {
    throw new TypeError('INVALID_WITNESS');
  }

  return function head(input, read) {
    let request;
    try {
      request = parseWitnessRequest(headPath, input);
    } catch {
      fail('INVALID_INPUT');
    }
    const { nonce, stamp, witness, owner, id } = request;
    if (request.pair !== pair || witness !== pin.node || stamp !== pin.stamp) fail('INVALID_INPUT');
    const current = directory.witness;
    if (current?.node !== pin.node || current.stamp !== pin.stamp) fail('UNAVAILABLE');

    // Use the same budget and strict local record checks as an ordinary
    // single read. Only a signed head may leave this endpoint.
    const { record } = read({ owner, id });
    try {
      return { nonce, stamp, head: record === null ? null : toHead(record) };
    } catch {
      fail('UNAVAILABLE');
    }
  };
}

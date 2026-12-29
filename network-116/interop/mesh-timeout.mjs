// Keep the cross-version relays independent of either runtime. Recognize
// only the advertised wire preference. Admission stays with the gateway.
export const socketTimeoutMs = 10_000;

export function forwardTimeout(req, res, body) {
  const ordinary = 9_000;
  if (req.method !== 'POST' || req.url !== '/v6/changes') return ordinary;
  const prefer = req.headersDistinct.prefer;
  if (prefer?.length !== 1 || prefer[0] !== 'wait=30') return ordinary;
  let input;
  try { input = JSON.parse(body); } catch { return ordinary; }
  const wait = input?.wait;
  if (input?.lane !== 'withdraw' || typeof wait?.epoch !== 'string'
      || !/^[A-Za-z0-9_-]{16,128}$/.test(wait.epoch)
      || !Number.isSafeInteger(wait.state) || wait.state < 0) return ordinary;

  // Restore the normal budget before Node assigns a pipelined response.
  res.setTimeout(33_000);
  res.prependOnceListener('finish', () => res.socket?.setTimeout(socketTimeoutMs));
  return 32_000;
}

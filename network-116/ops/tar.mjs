// Deterministic POSIX ustar subset. Only short ASCII paths from the release list.
const BLOCK = 512;

function octal(value, width) {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

function header(name, size) {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 'ascii');
  block.write(octal(0o644, 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(size, 12), 124);
  block.write(octal(0, 12), 136);
  block.fill(0x20, 148, 156);
  block.write('0', 156);
  block.write('ustar\x0000', 257);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(octal(checksum, 7) + ' ', 148);
  return block;
}

export function archive(entries) {
  const chunks = [];
  for (const [name, data] of entries) {
    chunks.push(header(name, data.length), data);
    const remainder = data.length % BLOCK;
    if (remainder) chunks.push(Buffer.alloc(BLOCK - remainder));
  }
  chunks.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(chunks);
}

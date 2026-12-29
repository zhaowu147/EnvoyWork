import { lockDirectory, observeStorage, parseOptions, prepareSocket, serve, USAGE } from './ops/run.mjs';

function openMail(provider, path, existing, heldLimit) {
  const options = heldLimit === undefined ? { path } : { path, heldLimit };
  if (!existing) return provider.openMailbox(options);
  try {
    return provider.openMailbox({ ...options, existing: true });
  } catch (error) {
    if (error.code !== 'UNAVAILABLE') throw error;
    return undefined;
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return;
  }
  if (process.versions.node.split('.')[0] !== '24') {
    console.error('NODE_24_REQUIRED');
    process.exitCode = 1;
    return;
  }

  const {
    path, mail, mesh, neighbors, portable, portableNeighbors,
    port, origin, peer, pair, witness, display, displayGroups, alternatives,
    proxySocket, existing: mailExisting = false, storeExisting = false,
    batchRead = false, singleReadReserve = 0, metrics = false,
    mergeReads = false, storeGuard = false, sessionLimit = 4096, mailHeldLimit,
  } = parseOptions(args);
  process.umask(0o077);
  const { openDirectory } = await import('./directory/index.mjs');
  const { createGateway } = await import('./gateway/index.mjs');

  const sync = peer ? await import('./sync/index.mjs') : null;
  const provider = mail ? await import('./mailbox/index.mjs') : null;
  const storage = mesh ? await import('./directory/mesh.mjs') : null;
  const portableStorage = portable ? await import('./directory/portable.mjs') : null;
  const network = mesh || portable ? await import('./mesh/index.mjs') : null;
  // Only the legacy five options inherit the site's startup mode.
  const groups = displayGroups ?? (display
    ? [{ ...display, mode: storeExisting ? 'existing' : 'create' }]
    : []);
  const proofs = groups.length ? await import('./sync/display.mjs') : null;

  // Reject an occupied or unsafe proxy endpoint before creating any new store.
  using socket = proxySocket ? prepareSocket(proxySocket) : null;
  // Lock all files before opening any database. Reverse-order disposal
  // covers failed startup as well as a normal return after HTTP has drained.
  using resources = new DisposableStack();
  const track = resource => resources.adopt(resource, item => item.close());
  const reserved = [];
  function lockStore(file, mode = storeExisting ? 'existing' : undefined) {
    const lock = lockDirectory(file, { existingOnly: mode === 'existing', createOnly: mode === 'create' });
    if (!lock) throw new Error('UNAVAILABLE');
    track(lock);
    reserved.push(file);
  }
  lockStore(path);
  if (mesh) lockStore(mesh);
  if (portable) lockStore(portable);
  for (const group of groups) lockStore(group.path, group.mode);
  const mailLock = mail && lockDirectory(mail, { existingOnly: mailExisting, reserved });
  if (mailLock) track(mailLock);
  const settings = { existing: storeExisting, storeGuard, sessionLimit };
  const directoryOptions = { path, pair, ...settings };
  if (witness) directoryOptions.witness = witness;
  const directory = track(openDirectory(directoryOptions));
  const index = storage ? track(storage.openMeshIndex({ path: mesh, ...settings })) : undefined;
  const portableIndex = portableStorage
    ? track(portableStorage.openPortableIndex({ path: portable, ...settings })) : undefined;
  const subscription = proofs ? track(proofs.openDisplays(groups)) : undefined;
  const mailbox = mailLock ? openMail(provider, mail, mailExisting, mailHeldLimit) : undefined;
  if (mailbox) track(mailbox);
  const server = createGateway({
    directory, origin, alternatives, peer, mailbox,
    mesh: index ? { index, neighbors } : undefined,
    portable: portableIndex ? { index: portableIndex, neighbors: portableNeighbors } : undefined,
    display: subscription?.proof.bind(subscription),
    proxySocket: Boolean(socket), batchRead, singleReadReserve, mergeReads, metrics,
  });
  if (storeGuard && metrics) {
    observeStorage(server, { directory, mesh: index, portable: portableIndex, mail: mail ? mailbox ?? null : undefined });
  }
  const starters = [];
  if (mailExisting && !mailbox) console.error('MAIL_UNAVAILABLE');
  if (sync) starters.push(() => sync.startSync({ directory, origin, peer }));
  if (index) starters.push(() => network.startMesh({ index, directory, origin, peer, neighbors }));
  if (portableIndex) {
    starters.push(() => network.startPortable({ index: portableIndex, origin, neighbors: portableNeighbors }));
  }
  if (subscription) starters.push(() => subscription.start());
  await serve(server, socket ?? port, ...starters);
}

main(process.argv.slice(2)).catch(error => {
  if (error.message === 'INVALID_OPTIONS') {
    console.error('INVALID_OPTIONS\n' + USAGE);
  } else {
    console.error('SERVICE_UNAVAILABLE');
  }
  process.exitCode = 1;
});

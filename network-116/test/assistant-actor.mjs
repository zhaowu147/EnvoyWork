// Test process only. One operation per process, loading strictly from the
// staged client package. No test code or confirmation policy ships with it.
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function requestDecision(preview) {
  const response = once(process, 'message');
  process.send({ preview });
  const [answer] = await response;
  return answer.decision;
}

async function act({ entry, action, file, create, draft, id, retry, query, peer }) {
  const module = pathToFileURL(resolve('assistant/index.mjs'));
  const { connect, createPublisher, createFinder, openHost,
    connectPairNode, connectPair, createPairFinder, createPeopleFinder } = await import(module.href);
  if (action === 'find' || action === 'people') {
    const allowPeer = async (other, node) => other === peer && node === new URL(entry).origin;
    const sources = peer ? await connectPair(entry, { allowPeer }) : { local: await connect(entry) };
    const finder = action === 'people' ? createPeopleFinder(sources)
      : peer ? createPairFinder(sources) : createFinder({ channel: sources.local });
    return { result: await finder.find(query) };
  }
  const channel = peer ? await connectPairNode(entry) : await connect(entry);

  const host = file ? await openHost({ path: file, create: create === true }) : null;
  try {
    // Start the measurement immediately before the actual signed transport.
    let sentAt;
    const timed = peer ? Object.freeze({
      ...channel,
      submit(record) {
        sentAt = performance.timeOrigin + performance.now();
        return channel.submit(record);
      },
    }) : channel;
    const publisher = createPublisher({ channel: timed, host, confirm: requestDecision });
    let result;
    switch (action) {
      case 'publish':
        result = await publisher.publish(draft);
        break;
      case 'edit':
        result = await publisher.edit(id, draft);
        break;
      case 'withdraw':
        result = await publisher.withdraw(id);
        break;
      case 'list':
        result = await publisher.list();
        break;
      case 'resume':
        result = await publisher.resume(id, retry ? { retry: true } : undefined);
        break;
      default:
        throw new Error('unsupported test action');
    }
    return { result, identity: await host?.identity(), sentAt };
  } finally {
    await host?.close();
  }
}

if (process.argv[2] === '--isolated-assistant') {
  const [input] = await once(process, 'message');
  try {
    process.send(await act(input));
  } catch (error) {
    process.send({ error: error?.code ?? 'UNEXPECTED_FAILURE' });
  } finally {
    process.disconnect();
  }
}

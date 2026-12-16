import assert from 'node:assert/strict';
import test from 'node:test';
import { UserQueue } from './user-queue.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('UserQueue serializes tasks for the same user and isolates errors', async () => {
  const queue = new UserQueue();
  const events: string[] = [];

  const t1 = queue.enqueue('62811@s.whatsapp.net', async () => {
    events.push('t1-start');
    await delay(40);
    events.push('t1-end');
    return 'one';
  });

  const t2 = queue.enqueue('62811@s.whatsapp.net', async () => {
    events.push('t2-fail');
    throw new Error('boom');
  });

  const t3 = queue.enqueue('62811@s.whatsapp.net', async () => {
    events.push('t3-run');
    return 'three';
  });

  assert.equal(t1.position, 0);
  assert.equal(t2.position, 1);
  assert.equal(t3.position, 2);

  assert.equal(await t1.promise, 'one');
  await assert.rejects(() => t2.promise, /boom/);
  assert.equal(await t3.promise, 'three');

  assert.deepEqual(events, ['t1-start', 't1-end', 't2-fail', 't3-run']);
  assert.equal(queue.getUserDepth('62811@s.whatsapp.net'), 0);
});

test('UserQueue runs different users concurrently', async () => {
  const queue = new UserQueue();
  let concurrent = 0;
  let maxConcurrent = 0;

  const job = async () => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await delay(40);
    concurrent -= 1;
  };

  await Promise.all([
    queue.enqueue('62811@s.whatsapp.net', job).promise,
    queue.enqueue('62822@s.whatsapp.net', job).promise,
  ]);

  assert.equal(maxConcurrent, 2);
});

import { test } from 'node:test';
import assert from 'node:assert';
import { executeWithRetry } from './retry.js';

test('executeWithRetry returns result on first attempt if successful', async () => {
  let calls = 0;
  const operation = async () => {
    calls++;
    return 'success';
  };

  const result = await executeWithRetry(operation, {
    maxRetries: 3,
    delayMs: 10,
  });

  assert.strictEqual(result, 'success');
  assert.strictEqual(calls, 1);
});

test('executeWithRetry retries on failure and succeeds when subsequent attempt passes', async () => {
  let calls = 0;
  const retryLogs: { attempt: number; error: any }[] = [];

  const operation = async () => {
    calls++;
    if (calls < 3) {
      throw new Error(`Attempt ${calls} failed`);
    }
    return 'recovered';
  };

  const result = await executeWithRetry(operation, {
    maxRetries: 3,
    delayMs: 5,
    onRetry: (attempt: number, error: any) => {
      retryLogs.push({ attempt, error });
    }
  });

  assert.strictEqual(result, 'recovered');
  assert.strictEqual(calls, 3);
  assert.strictEqual(retryLogs.length, 2);
  assert.strictEqual(retryLogs[0].attempt, 1);
  assert.strictEqual(retryLogs[0].error.message, 'Attempt 1 failed');
  assert.strictEqual(retryLogs[1].attempt, 2);
  assert.strictEqual(retryLogs[1].error.message, 'Attempt 2 failed');
});

test('executeWithRetry exhausts all retries and throws the last error', async () => {
  let calls = 0;
  const operation = async () => {
    calls++;
    throw new Error(`Failure on call ${calls}`);
  };

  await assert.rejects(
    async () => {
      await executeWithRetry(operation, {
        maxRetries: 3,
        delayMs: 5,
      });
    },
    {
      name: 'Error',
      message: 'Failure on call 3',
    }
  );

  assert.strictEqual(calls, 3);
});

test('executeWithRetry stops immediately when shouldRetry returns false', async () => {
  let calls = 0;
  const operation = async () => {
    calls++;
    throw new Error('Not retryable');
  };

  await assert.rejects(
    async () => {
      await executeWithRetry(operation, {
        maxRetries: 3,
        delayMs: 5,
        shouldRetry: () => false,
      });
    },
    {
      message: 'Not retryable',
    }
  );

  assert.strictEqual(calls, 1);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRunner } from './agent-runner.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('AgentRunner executes inside cwd, strips ANSI, and reports exit code', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-pty-cwd-'));
  const runner = new AgentRunner({
    bin: process.execPath,
    defaultArgs: ['-e'],
    killGraceMs: 300,
  });

  try {
    const controller = new AbortController();
    const res = await runner.run({
      cwd,
      prompt: 'console.log("\\x1b[32mhello-synera\\x1b[0m"); console.log(process.cwd());',
      signal: controller.signal,
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.exitCode, 0);
    assert.ok(res.output.includes('hello-synera'));
    assert.ok(!res.output.includes('\u001b['));
    assert.ok(res.output.includes(fs.realpathSync(cwd)));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('AgentRunner returns spawn_error when binary does not exist', async () => {
  const cwd = os.tmpdir();
  const runner = new AgentRunner({ bin: 'definitely-not-a-real-synera-bin-xyz' });
  const res = await runner.run({
    cwd,
    prompt: 'hi',
    signal: new AbortController().signal,
  });
  assert.equal(res.status, 'spawn_error');
});

test('AgentRunner abort kills entire process group including grandchild process', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'synera-pty-pg-'));
  const pidFile = path.join(cwd, 'grandchild.pid');
  const runner = new AgentRunner({
    bin: process.execPath,
    defaultArgs: ['-e'],
    killGraceMs: 250,
  });

  const script = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    console.log('READY');
    setInterval(() => {}, 1000);
  `;

  try {
    const controller = new AbortController();
    const runPromise = runner.run(
      { cwd, prompt: script, signal: controller.signal },
      {
        onData: (chunk) => {
          if (chunk.includes('READY') && !controller.signal.aborted) {
            controller.abort();
          }
        },
      },
    );

    const res = await runPromise;
    assert.equal(res.status, 'cancelled');

    // Allow OS a brief moment to finish reaping grandchild
    await new Promise((r) => setTimeout(r, 150));
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchildPid > 1);
    assert.equal(isPidAlive(grandchildPid), false, `grandchild PID ${grandchildPid} should be dead`);
    assert.equal(runner.listActive().length, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('AgentRunner terminates process on timeout', async () => {
  const runner = new AgentRunner({
    bin: process.execPath,
    defaultArgs: ['-e'],
    defaultTimeoutMs: 250,
    killGraceMs: 150,
  });

  const res = await runner.run({
    cwd: os.tmpdir(),
    prompt: 'setInterval(() => {}, 1000);',
    signal: new AbortController().signal,
  });
  assert.equal(res.status, 'timeout');
});

test('AgentRunner detects ANSI-colored interactive prompt after idle window and accepts reply', async () => {
  const runner = new AgentRunner({
    bin: process.execPath,
    defaultArgs: ['-e'],
    idlePromptMs: 120,
    killGraceMs: 200,
  });

  const script = `
    process.stdout.write('\\x1b[36mApply patch now? [y/N] \\x1b[0m');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      if (d.trim().toLowerCase() === 'y') {
        console.log('PATCH_APPLIED');
        process.exit(0);
      }
      console.log('ABORTED');
      process.exit(1);
    });
  `;

  let detectedPrompt = '';
  const res = await runner.run(
    {
      cwd: os.tmpdir(),
      prompt: script,
      signal: new AbortController().signal,
      timeoutMs: 5000,
    },
    {
      onPrompt: (event, handle) => {
        detectedPrompt = event.promptLine;
        assert.equal(handle.isAlive(), true);
        handle.respond('y\n');
      },
    },
  );

  assert.equal(detectedPrompt, 'Apply patch now? [y/N]');
  assert.equal(res.status, 'completed');
  assert.ok(res.output.includes('PATCH_APPLIED'));
});

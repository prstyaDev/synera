#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { resolveConfig, splitArgs, stripAnsi, type CoreConfig } from '@synera/core';
import { formatInitReport, runInit } from './commands/init.js';
import { runInteractiveSim, runOneShotExec } from './commands/sim.js';
import { runStart } from './commands/start.js';
import { runStatusReport } from './commands/status.js';

function printCliHelp(): void {
  console.log(
    [
      'SYNERA CLI — v0.1.0-alpha',
      '',
      'Pemakaian:',
      '  synera init [--phone <nomor>] [--name <nama>] [--lid <lid>]',
      '              [--db <path>] [--workspaces <dir>]',
      '  synera status [--db <path>] [--workspaces <dir>]',
      '  synera sim [--from <nomor>] [--agent <bin>] [--agent-args="<args>"]',
      '  synera exec "<pesan>" [--from <nomor>] [--agent <bin>] [--agent-args="<args>"]',
      '  synera start [--pair-phone <nomor-bot>] [--allow-self-chat] [--reset-auth]',
      '               [--db <path>] [--workspaces <dir>] [--agent <bin>] [--agent-args="<args>"]',
      '  synera skill       (Manajemen SKILL.md — hadir di Minggu 3)',
      '  synera help',
    ].join('\n'),
  );
}

function applyOverrides(
  base: CoreConfig,
  values: {
    db?: string;
    workspaces?: string;
    agent?: string;
    'agent-args'?: string;
  },
): CoreConfig {
  return {
    ...base,
    dbPath: values.db
      ? values.db === ':memory:'
        ? ':memory:'
        : path.resolve(process.cwd(), values.db)
      : base.dbPath,
    workspacesDir: values.workspaces
      ? path.resolve(process.cwd(), values.workspaces)
      : base.workspacesDir,
    agentBin: values.agent ? values.agent : base.agentBin,
    agentArgs:
      typeof values['agent-args'] === 'string' ? splitArgs(values['agent-args']) : base.agentArgs,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printCliHelp();
    return;
  }

  const rest = argv.slice(1);
  const baseConfig = resolveConfig(process.env, process.cwd());

  if (command === 'init') {
    const { values } = parseArgs({
      args: rest,
      options: {
        phone: { type: 'string', short: 'p' },
        name: { type: 'string', short: 'n' },
        lid: { type: 'string' },
        db: { type: 'string' },
        workspaces: { type: 'string' },
        'non-interactive': { type: 'boolean', default: false },
      },
      allowPositionals: false,
    });
    const config = applyOverrides(baseConfig, values);
    const result = await runInit({
      config,
      phone: values.phone,
      name: values.name,
      lid: values.lid,
      interactive: values['non-interactive'] ? false : undefined,
    });
    console.log(formatInitReport(result));
    return;
  }

  if (command === 'status') {
    const { values } = parseArgs({
      args: rest,
      options: {
        db: { type: 'string' },
        workspaces: { type: 'string' },
        agent: { type: 'string' },
      },
      allowPositionals: false,
    });
    const config = applyOverrides(baseConfig, values);
    console.log(runStatusReport(config));
    return;
  }

  if (command === 'sim') {
    const { values } = parseArgs({
      args: rest,
      options: {
        from: { type: 'string' },
        db: { type: 'string' },
        workspaces: { type: 'string' },
        agent: { type: 'string' },
        'agent-args': { type: 'string' },
      },
      allowPositionals: false,
    });
    const config = applyOverrides(baseConfig, values);
    process.exitCode = await runInteractiveSim({ config, from: values.from });
    return;
  }

  if (command === 'exec') {
    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        from: { type: 'string' },
        db: { type: 'string' },
        workspaces: { type: 'string' },
        agent: { type: 'string' },
        'agent-args': { type: 'string' },
      },
      allowPositionals: true,
    });
    const config = applyOverrides(baseConfig, values);
    process.exitCode = await runOneShotExec({
      config,
      from: values.from,
      prompt: positionals.join(' '),
    });
    return;
  }

  if (command === 'start') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'pair-phone': { type: 'string' },
        'allow-self-chat': { type: 'boolean' },
        'reset-auth': { type: 'boolean', default: false },
        db: { type: 'string' },
        workspaces: { type: 'string' },
        agent: { type: 'string' },
        'agent-args': { type: 'string' },
      },
      allowPositionals: false,
    });
    const config = applyOverrides(baseConfig, values);
    process.exitCode = await runStart({
      config,
      pairPhone: values['pair-phone'],
      allowSelfChat: values['allow-self-chat'],
      resetAuth: values['reset-auth'],
    });
    return;
  }

  if (command === 'skill') {
    console.log('Skill Engine (`skills/*/SKILL.md`) baru akan dibuat di Minggu 3 ya.');
    return;
  }

  console.error(`Perintah "${stripAnsi(command)}" belum dikenal. Coba \`synera help\`.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Error: ${stripAnsi(err instanceof Error ? err.message : String(err))}`);
  process.exitCode = 1;
});

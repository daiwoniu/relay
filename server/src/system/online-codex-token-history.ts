import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CODEX_HISTORY_PAGE_SIZE, tokenHistoryEngineSchema, type TokenHistoryEngine } from '../storage/codex-history-contract.js';
import { readCodexTokenHistory } from '../storage/codex-token-history.js';
import { defaultOpenCodeHistoryDatabase, readOpenCodeTokenHistory } from '../storage/opencode-token-history.js';
import { defaultCodeBuddyHistoryRoot, readCodeBuddyTokenHistory } from '../storage/codebuddy-token-history.js';
import { executeStoredCommand } from '../storage/command-outcome.js';
import type { CoreCommandInputs, CoreCommandName, CoreStoragePort, StorageCommandEnvelope } from '../storage/contracts.js';

const maintenance = { kind: 'system', purpose: 'maintenance' } as const;
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const requestSchema = z.object({
  id: z.string().uuid(), storeId: z.string().min(1).max(256), since: timestamp, until: timestamp,
  engine: tokenHistoryEngineSchema.default('codex'),
}).strict().refine(value => value.until > value.since && value.until - value.since <= 31 * 86400_000);
const pendingDirectory = (database: string, engine: TokenHistoryEngine) => `${database}.${engine}-history.pending`;
const resultFile = (database: string) => `${database}.codex-history.result.json`;

export async function queueOnlineTokenHistory(database: string, storeId: string, since: Date, until: Date, engine: TokenHistoryEngine = 'codex') {
  const request = requestSchema.parse({ id: randomUUID(), storeId, since: since.getTime(), until: Math.min(until.getTime(), Date.now()), engine });
  const pending = pendingDirectory(database, engine), temporary = `${pending}.${request.id}.tmp`;
  const draft = path.join(temporary, 'request.json');
  await fs.mkdir(temporary, { mode: 0o700 });
  let published = false;
  try {
    const { engine: source, ...legacyRequest } = request;
    await fs.writeFile(draft, JSON.stringify(source === 'codex' ? legacyRequest : request), { flag: 'wx', mode: 0o600 });
    // Publishing a nonempty directory cannot overwrite another pending job.
    await fs.rename(temporary, pending);
    published = true;
  } finally {
    if (!published) {
      try { await fs.unlink(draft); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await fs.rmdir(temporary);
    }
  }
  return { id: request.id, filename: path.join(pending, 'request.json') };
}

async function readSmallJson(filename: string): Promise<unknown> {
  const stat = await fs.lstat(filename).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw Error('CODEX_HISTORY_INVALID_CONTROL_FILE');
  if (stat.nlink !== 1) throw Error('CODEX_HISTORY_INVALID_CONTROL_FILE');
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw Error('CODEX_HISTORY_INVALID_CONTROL_FILE');
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) throw Error('CODEX_HISTORY_INVALID_CONTROL_FILE');
    return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
}

async function findPendingDirectory(database: string, engine: TokenHistoryEngine) {
  const directory = pendingDirectory(database, engine);
  const stat = await fs.lstat(directory).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('CODEX_HISTORY_INVALID_CONTROL_FILE');
  return directory;
}

interface Options {
  database: string;
  codexHome: string;
  openCodeDatabase?: string;
  codeBuddyHome?: string;
  port: Pick<CoreStoragePort, 'execute' | 'lookup'>;
  storeId: string;
  generation: number;
  assertExclusiveWriter: () => Promise<void>;
  diagnostic: (code: string) => void;
}

export class OnlineTokenHistory {
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly options: Options) {}

  start() {
    if (this.timer || this.abort.signal.aborted) return;
    this.timer = setInterval(() => { void this.poll(); }, 3000);
    this.timer.unref();
  }

  poll(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.process().catch(() => this.options.diagnostic('CODEX_HISTORY_ONLINE_UNCONFIRMED'))
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  async close() {
    if (this.timer) clearInterval(this.timer);
    this.abort.abort();
    await this.running;
  }

  private async command<K extends CoreCommandName>(operationId: string, name: K, input: CoreCommandInputs[K]) {
    this.abort.signal.throwIfAborted();
    const { port, storeId, generation } = this.options;
    await this.options.assertExclusiveWriter();
    this.abort.signal.throwIfAborted();
    return executeStoredCommand<K>(port, { protocolVersion: 1, storeId, workerGeneration: generation,
      requestId: randomUUID(), operationId, principal: maintenance, command: { name, input },
    } as StorageCommandEnvelope & { command: { name: K; input: CoreCommandInputs[K] } });
  }

  private async process() {
    const { database, storeId, port, codexHome } = this.options;
    const directory = await findPendingDirectory(database, 'codex') ?? await findPendingDirectory(database, 'opencode')
      ?? await findPendingDirectory(database, 'codebuddy');
    if (!directory) return;
    const raw = await readSmallJson(path.join(directory, 'request.json'));
    if (raw === null) return;
    const request = requestSchema.parse(raw);
    if (directory !== pendingDirectory(database, request.engine)) throw Error('CODEX_HISTORY_INVALID_CONTROL_FILE');
    await this.options.assertExclusiveWriter();
    const retire = async () => {
      const retired = `${directory}.${request.id}.done`;
      await fs.rename(directory, retired);
      await fs.unlink(path.join(retired, 'request.json'));
      await fs.rmdir(retired);
    };
    const priorResult = await readSmallJson(resultFile(database));
    if (priorResult && typeof priorResult === 'object' && 'id' in priorResult && priorResult.id === request.id) {
      await retire();
      return;
    }
    const publish = async (details: object) => {
      await this.options.assertExclusiveWriter();
      const target = resultFile(database), temporary = `${target}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({ id: request.id, engine: request.engine, ...details }), { flag: 'wx', mode: 0o600 });
      try { await fs.rename(temporary, target); }
      catch (error) { await fs.unlink(temporary); throw error; }
      await retire();
    };
    if (request.storeId !== storeId) { await publish({ state: 'rejected', code: 'STORE_MISMATCH' }); return; }
    const operationId = `codex-history:${request.id}:commit`;
    const receipt = await port.lookup({ storeId, operationId, principal: maintenance });
    if (receipt.state === 'committed' && receipt.commandName === 'usage.commitCodexHistory') {
      await publish({ state: 'committed', summary: receipt.value });
      return;
    }
    if (receipt.state === 'rejected' && receipt.commandName === 'usage.commitCodexHistory') {
      await publish({ state: 'rejected', code: receipt.code });
      return;
    }
    if (receipt.state !== 'not-found') throw Error('CODEX_HISTORY_RECEIPT_UNCONFIRMED');

    let scan: Awaited<ReturnType<typeof readCodexTokenHistory> | ReturnType<typeof readOpenCodeTokenHistory> | ReturnType<typeof readCodeBuddyTokenHistory>>;
    try {
      const since = new Date(request.since), until = new Date(request.until), signal = this.abort.signal;
      switch (request.engine) {
        case 'opencode': scan = await readOpenCodeTokenHistory(this.options.openCodeDatabase ?? defaultOpenCodeHistoryDatabase(), since, until, signal); break;
        case 'codebuddy': scan = await readCodeBuddyTokenHistory(this.options.codeBuddyHome ?? defaultCodeBuddyHistoryRoot(), since, until, signal); break;
        default: scan = await readCodexTokenHistory(codexHome, since, until, signal);
      }
    }
    catch {
      if (!this.abort.signal.aborted) await publish({ state: 'rejected', code: 'SOURCE_SCAN_FAILED' });
      return;
    }
    if (scan.invalid) { await publish({ state: 'rejected', code: 'INVALID_SOURCE_RECORDS', invalid: scan.invalid }); return; }
    const requestCount = scan.requests.length;
    if (requestCount === 0) { await publish({ state: 'committed', summary: { insertable: 0, tokens: 0 }, scannedRequests: 0 }); return; }
    const jobId = randomUUID();
    let pageCount = 0;
    for (let offset = 0; offset < requestCount; offset += CODEX_HISTORY_PAGE_SIZE) {
      const index = pageCount++;
      const result = await this.command(`codex-history:${jobId}:page:${index}`, 'usage.stageCodexHistory', {
        jobId, index, requests: scan.requests.slice(offset, offset + CODEX_HISTORY_PAGE_SIZE),
      });
      if (result.state === 'rejected') { await publish({ state: 'rejected', code: result.code }); return; }
      if (result.state !== 'committed') throw Error('CODEX_HISTORY_STAGE_UNCONFIRMED');
    }
    const result = await this.command(operationId, 'usage.commitCodexHistory', { jobId, pageCount, requestCount, engine: request.engine });
    if (result.state === 'committed') {
      await publish({ state: 'committed', summary: result.value, scannedRequests: requestCount,
        duplicates: scan.duplicate, unresolved: scan.unclassified });
    } else if (result.state === 'rejected') await publish({ state: 'rejected', code: result.code });
    else throw Error('CODEX_HISTORY_COMMIT_UNCONFIRMED');
  }
}

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function resolveHostBinary(repoRoot: string): string {
  const { version } = JSON.parse(readFileSync(join(repoRoot, 'extension/package.json'), 'utf8'));
  const bin = process.platform === 'win32' ? 'gcb-host.exe' : 'gcb-host';
  const override = process.env.GCB_E2E_HOST_PATH;
  const candidates = override
    ? [resolve(override)]
    : ['debug', 'release'].map(profile => join(repoRoot, 'host/target', profile, bin));
  const errors: string[] = [];
  for (const file of candidates) {
    if (!existsSync(file)) {
      errors.push(`${file} missing`);
      continue;
    }
    const actual = execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (actual === `gcb-host ${version}`) {
      console.log(`Testing ${actual} at ${file}`);
      return file;
    }
    errors.push(`${file} reported ${actual}`);
  }
  throw new Error(`Set GCB_E2E_HOST_PATH to gcb-host ${version}. ${errors.join(', ')}`);
}

export function hostEnv(dataDir: string, workspaceDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: dataDir,
    USERPROFILE: dataDir,
    LOCALAPPDATA: dataDir,
    APPDATA: dataDir,
    GCB_HOME_OVERRIDE: dataDir,
    GCB_LESSONS_DIR: join(dataDir, 'lessons'),
    GCB_DATA_DIR: dataDir,
    GCB_TEST_PICKER_PATH: workspaceDir,
    GCB_SKIP_WIN_REG_CHECK: '1',
    GCB_AUTO_PROMPT_AUTHORIZE: '0',
    GCB_AUTO_LAUNCH_BROWSER: '0',
  };
}

export class StdioNativeHostBridge {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private pending = new Map<string, { resolve: (resp: unknown) => void; reject: (error: Error) => void }>();

  constructor(exePath: string, dataDir: string, pickerTargetDir: string) {
    this.proc = spawn(exePath, [], {
      cwd: dataDir,
      env: hostEnv(dataDir, pickerTargetDir),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const fail = (error: Error) => {
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
    };
    this.proc.on('error', fail);
    this.proc.on('exit', code => fail(new Error(`gcb-host exited (${code})`)));
    this.proc.stderr.pipe(process.stderr);
    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= 4) {
        const frameLen = this.buffer.readUInt32LE(0);
        if (this.buffer.length < 4 + frameLen) break;
        const jsonBytes = this.buffer.subarray(4, 4 + frameLen);
        this.buffer = this.buffer.subarray(4 + frameLen);
        const msg = JSON.parse(jsonBytes.toString('utf-8')) as { id: string };
        this.pending.get(msg.id)?.resolve(msg);
        this.pending.delete(msg.id);
      }
    });
  }

  sendFrame(req: { v: number; id: string; method: string; params?: Record<string, unknown> }): Promise<unknown> {
    const payload = Buffer.from(JSON.stringify(req), 'utf-8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    return new Promise((resolve, reject) => {
      this.pending.set(req.id, { resolve, reject });
      this.proc.stdin.write(Buffer.concat([header, payload]));
    });
  }

  async close(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    await new Promise<void>(resolve => {
      this.proc.once('close', () => resolve());
      this.proc.stdin.end();
      this.proc.kill();
    });
  }
}

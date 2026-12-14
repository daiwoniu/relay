import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { unavailable, type Confirm, type ToolOutput } from './interactive.js';

type Control = { key: string; label: string };
interface Result { identity: string; rows?: Control[]; jpeg?: string; ok?: boolean }

function invoke(data: object, signal: AbortSignal): Promise<Result> {
  return new Promise((resolve,reject) => {
    const script = fileURLToPath(new URL('./window.ps1', import.meta.url));
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const child = execFile(exe, ['-NoProfile','-NonInteractive','-File',script],
      { signal, timeout: 15_000, windowsHide: true, maxBuffer: 3_000_000, encoding: 'utf8' }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
      });
    child.stdin?.on('error', reject);
    child.stdin?.end(Buffer.from(JSON.stringify(data)).toString('base64') + '\n');
  });
}

export class WindowSession {
  private identity?: string;
  private refs = new Map<number,Control>();
  private sequence = 0;
  constructor(private readonly title: string, private readonly confirm: Confirm,
    private readonly signal: AbortSignal, private readonly execute = invoke) {}
  async run(action: string, id?: number, value?: string): Promise<ToolOutput> {
    const ref = this.refs.get(id ?? -1);
    if (action === 'scroll' || action === 'fill' && !value) return unavailable();
    if (action === 'click' || action === 'fill') {
      if (!ref || !await this.confirm('窗口「' + this.title + '」' + (action === 'click' ? '点击' : '填写 ' + value + ' → ') + ref.label)) return unavailable();
    } else if (!await this.confirm('允许将前台窗口「' + this.title + '」的' +
      (action === 'screenshot' ? '截图' : '控件名称') + '发送给当前模型？')) return unavailable();
    this.signal.throwIfAborted();
    const result = await this.execute({ title: this.title, identity: this.identity, action, ...ref, value }, this.signal);
    this.signal.throwIfAborted();
    this.identity = result.identity;
    if (result.jpeg) return { text: this.title, jpeg: result.jpeg };
    this.refs.clear();
    if (result.ok) return { text: '已执行，请重新读取控件核实。' };
    const lines = (result.rows ?? []).map(control => {
      this.refs.set(++this.sequence, control);
      return '[' + this.sequence + '] ' + control.label;
    });
    return { text: lines.join('\n') || '未找到可用控件' };
  }
}

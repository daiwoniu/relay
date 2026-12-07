import { parseRelayFileChangeReport } from '../../messages/file-change-report.js';

const MAX_REPORT_LENGTH = 256 * 1024;

/** Keep the per-turn report out of streamed and saved assistant text. */
export class AcpFileChangeReport {
  private pending = '';
  private readonly marker: string;
  private readonly endMarker: string;

  constructor(turnKey: string) {
    this.marker = `<relay_file_changes_${turnKey}>`;
    this.endMarker = `</relay_file_changes_${turnKey}>`;
  }

  get instruction(): string {
    return '【Relay 文件汇总】本轮若通过脚本、命令或编辑工具实际新增、修改、删除文件，请在最终回复正文之后另起一行附上结构化报告。列出本轮实际改动的项目相对文件路径，包括生成和复制的产物。只报告文件且操作须成功。changeType 可选 added、modified、deleted，移动请分别报告旧路径 deleted 和新路径 added。没有变更时省略。格式如下，不要加 Markdown 代码围栏：\n'
      + `${this.marker}{"version":1,"reportedFileChanges":[{"path":"output/example.mp4","changeType":"added"}]}${this.endMarker}`;
  }

  push(chunk: string): string {
    const text = this.pending + chunk;
    const start = text.indexOf(this.marker);
    if (start !== -1) {
      if (text.length - start <= MAX_REPORT_LENGTH) {
        this.pending = text.slice(start);
        return text.slice(0, start);
      }
      this.pending = '';
      return text;
    }
    // Retain only the suffix that could be the beginning of a split marker.
    let retain = Math.min(this.marker.length - 1, text.length);
    while (retain > 0 && !this.marker.startsWith(text.slice(-retain))) retain--;
    this.pending = retain > 0 ? text.slice(-retain) : '';
    return retain > 0 ? text.slice(0, -retain) : text;
  }

  finish() {
    const tail = this.pending;
    this.pending = '';
    const trimmed = tail.trimEnd();
    if (trimmed.startsWith(this.marker) && trimmed.endsWith(this.endMarker)) {
      try {
        const payload = JSON.parse(trimmed.slice(this.marker.length, -this.endMarker.length));
        return { text: '', report: parseRelayFileChangeReport(payload) };
      } catch {
        return { text: '', report: null };
      }
    }
    return { text: tail, report: null };
  }
}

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
    return '【Relay 文件汇总】仅本轮成功改动文件时在文末另起一行按下例报告项目相对路径，含脚本产物。类型 added/modified/deleted，移动记删旧增新。无变更省略，不用代码围栏。\n'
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

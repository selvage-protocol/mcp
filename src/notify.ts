import type { JsonRpcNotification } from './jsonrpc.ts';
import type { Activity } from './session.ts';

export const LOG_LEVELS = [
  'debug',
  'info',
  'notice',
  'warning',
  'error',
  'critical',
  'alert',
  'emergency',
] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LoggingControl {
  setLevel(level: LogLevel): void;
}

export interface ActivitySink {
  (message: JsonRpcNotification): void;
}

export class ActivityChannel implements LoggingControl {
  private sink: ActivitySink | undefined;
  private minimum: number | undefined;

  attach(sink: ActivitySink): void {
    this.sink = sink;
  }

  setLevel(level: LogLevel): void {
    this.minimum = LOG_LEVELS.indexOf(level);
  }

  deliver(activity: Activity): void {
    const sink = this.sink;
    if (sink === undefined) {
      return;
    }
    if (this.minimum !== undefined && LOG_LEVELS.indexOf('info') < this.minimum) {
      return;
    }
    sink({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', logger: 'selvage', data: payload(activity) },
    });
  }
}

function payload(activity: Activity): Record<string, unknown> {
  if (activity.kind === 'document') {
    return {
      selvage: 'document',
      path: activity.path,
      length: activity.length,
      appeared: activity.appeared,
      truncated: activity.truncated,
      hunk: [...activity.hunk],
    };
  }
  return { selvage: 'peers', joined: [...activity.joined], left: [...activity.left] };
}

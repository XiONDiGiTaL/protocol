import { redactSensitiveText } from './util.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99
};

export interface LoggerOptions {
  level?: LogLevel;
  secrets?: string[];
  sink?: (line: string) => void;
}

export class Logger {
  private readonly level: LogLevel;
  private readonly secrets: string[];
  private readonly sink: (line: string) => void;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.secrets = [...(options.secrets ?? [])].filter((secret) => secret.length >= 6);
    this.sink = options.sink ?? ((line) => console.log(line));
  }

  addSecret(secret: string): void {
    if (secret && secret.length >= 6) this.secrets.push(secret);
  }

  redact(value: string): string {
    return redactSensitiveText(value, this.secrets);
  }

  private emit(level: Exclude<LogLevel, 'silent'>, message: string): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const prefix = `[protocol:${level}]`;
    this.sink(`${prefix} ${this.redact(message)}`);
  }

  debug(message: string): void {
    this.emit('debug', message);
  }

  info(message: string): void {
    this.emit('info', message);
  }

  warn(message: string): void {
    this.emit('warn', message);
  }

  error(message: string): void {
    this.emit('error', message);
  }

  mask(value: string): void {
    if (!value || value.length < 6) return;
    this.secrets.push(value);
    if (process.env.GITHUB_ACTIONS === 'true') {
      process.stdout.write(`::add-mask::${value}\n`);
    }
  }
}

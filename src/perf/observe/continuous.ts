/**
 * Continuous profiling - push sampled profiles to a remote collector
 *
 * Pushes folded-stack text or raw pprof files to a Pyroscope-compatible
 * ingest endpoint (POST /ingest). Grafana Alloy exposes the same
 * pyroscope.receive_http API, so one implementation covers both.
 * Parca-compatible collectors that accept folded text over HTTP can reuse
 * pushFoldedStacks with a custom path.
 */

import fs from 'node:fs/promises';
import { PerfError, PerfErrorCode } from '../errors.js';

/** Labels attached to a pushed profile (app{cpu="high"} style) */
export type ProfileLabels = Record<string, string>;

/** Options for pushFoldedStacks */
export interface PushFoldedOptions {
  /** Full ingest URL, e.g. http://pyroscope:4040/ingest */
  url: string;
  /** Profile name, e.g. myapp.cpu */
  name: string;
  labels?: ProfileLabels;
  from?: number;
  until?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** Options for pushPyroscope */
export interface PushPyroscopeOptions {
  serverAddress: string;
  appName: string;
  labels?: ProfileLabels;
  from?: number;
  until?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** Result of a push request */
export interface PushResult {
  status: number;
  body: string;
}

function renderName(name: string, labels: ProfileLabels = {}): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return name;
  }
  const rendered = entries
    .map(([key, value]) => key + '="' + value.replace(/"/g, '') + '"')
    .join(',');
  return name + '{' + rendered + '}';
}

function buildIngestUrl(
  serverAddress: string,
  name: string,
  labels: ProfileLabels | undefined,
  format: string,
  from: number | undefined,
  until: number | undefined,
): string {
  const base = serverAddress.endsWith('/') ? serverAddress.slice(0, -1) : serverAddress;
  const params = new URLSearchParams();
  params.set('name', renderName(name, labels ?? {}));
  if (format === 'pprof') {
    params.set('format', 'pprof');
  }
  const now = Math.floor(Date.now() / 1000);
  params.set('from', String(from ?? now - 60));
  params.set('until', String(until ?? now));
  return base + '/ingest?' + params.toString();
}

async function postText(
  url: string,
  body: string | Buffer,
  contentType: string,
  headers: Record<string, string> | undefined,
  timeoutMs: number,
): Promise<PushResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': contentType, ...(headers ?? {}) },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    throw new PerfError(
      PerfErrorCode.AttachFailed,
      'Failed to push profile to ' + url + ': ' + (error as Error).message,
      ['Verify the collector address and that the ingest endpoint is enabled.'],
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      'Collector rejected the profile (HTTP ' + response.status + ')' + (text.trim() === '' ? '' : ': ' + text.trim().slice(0, 200)),
      ['Verify the application name, labels and collector version.'],
    );
  }
  return { status: response.status, body: text };
}

/**
 * Push folded-stack text to any HTTP collector (Pyroscope, Alloy,
 * or a Parca-compatible folded-text receiver).
 */
export async function pushFoldedStacks(
  foldedStacks: string[] | string,
  options: PushFoldedOptions,
): Promise<PushResult> {
  if (options.url.trim() === '' || options.name.trim() === '') {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      'Continuous push requires a URL and a profile name',
      ['Pass url and name explicitly.'],
    );
  }
  const joined = Array.isArray(foldedStacks) ? foldedStacks.join('\n') : foldedStacks;
  if (joined.trim() === '') {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      'Cannot push an empty folded-stacks payload',
      ['Collect a CPU profile first.'],
    );
  }
  const body = joined.endsWith('\n') ? joined : joined + '\n';
  return postText(options.url, body, 'text/plain', options.headers, options.timeoutMs ?? 30000);
}

/**
 * Push folded stacks (or a raw .pprof file) to Pyroscope / Grafana Alloy.
 */
export async function pushPyroscope(
  profile: string[] | string | { pprofFile: string },
  options: PushPyroscopeOptions,
): Promise<PushResult> {
  if (options.serverAddress.trim() === '' || options.appName.trim() === '') {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      'Pyroscope push requires a server address and an application name',
      ['Pass serverAddress and appName explicitly.'],
    );
  }
  const timeoutMs = options.timeoutMs ?? 30000;
  if (typeof profile === 'object' && !Array.isArray(profile)) {
    let content: Buffer;
    try {
      content = await fs.readFile(profile.pprofFile);
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        'pprof file is not readable: ' + profile.pprofFile,
        ['Check that the profile file exists.'],
        { cause: error },
      );
    }
    const url = buildIngestUrl(
      options.serverAddress,
      options.appName,
      options.labels,
      'pprof',
      options.from,
      options.until,
    );
    return postText(url, content, 'application/octet-stream', options.headers, timeoutMs);
  }
  const joined = Array.isArray(profile) ? profile.join('\n') : profile;
  if (joined.trim() === '') {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      'Cannot push an empty folded-stacks payload',
      ['Collect a CPU profile first.'],
    );
  }
  const url = buildIngestUrl(
    options.serverAddress,
    options.appName,
    options.labels,
    'folded',
    options.from,
    options.until,
  );
  const body = joined.endsWith('\n') ? joined : joined + '\n';
  return postText(url, body, 'text/plain', options.headers, timeoutMs);
}

/** Push a raw pprof file to a Pyroscope / Alloy ingest endpoint */
export async function pushPprofFile(
  profileFile: string,
  options: PushPyroscopeOptions,
): Promise<PushResult> {
  return pushPyroscope({ pprofFile: profileFile }, options);
}

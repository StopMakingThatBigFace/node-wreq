import type {
  NativeRequestOptions,
  NativeResponse,
  NativeWebSocketConnectOptions,
  NativeWebSocketConnection,
  NativeWebSocketReadResult,
} from '../types';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type NativeBinding = {
  request: (options: NativeRequestOptions) => {
    handle: number;
    promise: Promise<NativeResponse>;
  };
  cancelRequest: (handle: number) => boolean;
  createUpload: () => number;
  writeUploadChunk: (handle: number, chunk: Buffer) => Promise<void>;
  failUpload: (handle: number, message: string) => Promise<void>;
  finishUpload: (handle: number) => boolean;
  releaseClient: (clientId: number) => boolean;
  websocketConnect: (options: NativeWebSocketConnectOptions) => {
    handle: number;
    promise: Promise<NativeWebSocketConnection>;
  };
  websocketCancelConnect: (handle: number) => boolean;
  websocketRead: (handle: number) => Promise<NativeWebSocketReadResult>;
  websocketSendText: (handle: number, text: string) => Promise<void>;
  websocketSendBinary: (handle: number, data: Buffer) => Promise<void>;
  websocketClose: (handle: number, code?: number, reason?: string) => Promise<void>;
  websocketTerminate: (handle: number) => boolean;
  readBodyChunk: (
    handle: number,
    size?: number
  ) => Promise<{
    chunk: Buffer;
    done: boolean;
  }>;
  readBodyAll: (handle: number) => Promise<Buffer>;
  cancelBody: (handle: number) => boolean;
  forbidBodyRecycle: (handle: number) => boolean;
  getProfiles: () => string[];
};

export type NativeTarget = {
  binaryName: string;
  packageName: string;
};

export type LinuxLibc = 'gnu' | 'musl';

export type LibcProbes = {
  /** `process.report.getReport().header` / `.sharedObjects`, when reports are available. */
  report?: () => { glibcVersionRuntime?: unknown; sharedObjects?: unknown } | undefined;
  /** Contents of a file, or `undefined` when it cannot be read. */
  readFile: (path: string) => string | undefined;
  /** Combined stdout/stderr of `ldd --version`, or `undefined` when it cannot be run. */
  lddVersion: () => string | undefined;
};

export type BindingLoadAttempt = {
  id: string;
  error: unknown;
};

const SUPPORTED_TARGETS =
  'darwin-x64, darwin-arm64, linux-x64-gnu, linux-x64-musl, linux-arm64-gnu, linux-arm64-musl, win32-x64-msvc';

let nativeBinding: NativeBinding | undefined;

function libcFromText(text: string | undefined): LinuxLibc | undefined {
  if (!text) {
    return undefined;
  }

  const lowered = text.toLowerCase();

  if (lowered.includes('musl')) {
    return 'musl';
  }

  if (
    lowered.includes('glibc') ||
    lowered.includes('gnu c library') ||
    lowered.includes('gnu libc')
  ) {
    return 'gnu';
  }

  return undefined;
}

/**
 * Decides which libc the running Node process uses, or `undefined` when no probe is conclusive.
 *
 * Probes run from most to least reliable: the process report describes the libc this very process
 * is linked against (so it is right inside containers whose base image differs from the host),
 * then the `ldd` script on disk, then `ldd --version`. A missing `ldd` says nothing about the libc
 * (distroless glibc images ship without it), so it is not treated as evidence of musl.
 */
export function detectLinuxLibc(probes: LibcProbes): LinuxLibc | undefined {
  let report: ReturnType<NonNullable<LibcProbes['report']>>;

  try {
    report = probes.report?.();
  } catch {
    report = undefined;
  }

  if (report) {
    if (typeof report.glibcVersionRuntime === 'string' && report.glibcVersionRuntime) {
      return 'gnu';
    }

    if (
      Array.isArray(report.sharedObjects) &&
      report.sharedObjects.some(
        (path) => typeof path === 'string' && /(?:^|\/)(?:ld-musl-|libc\.musl-)/.test(path)
      )
    ) {
      return 'musl';
    }
  }

  return libcFromText(probes.readFile('/usr/bin/ldd')) ?? libcFromText(probes.lddVersion());
}

function linuxTarget(arch: string, libc: LinuxLibc): NativeTarget | undefined {
  if (arch !== 'x64' && arch !== 'arm64') {
    return undefined;
  }

  return {
    binaryName: `node-wreq.linux-${arch}-${libc}.node`,
    packageName: `@node-wreq/linux-${arch}-${libc}`,
  };
}

/**
 * Lists the prebuilt targets to try, best guess first. On Linux both libc variants are listed so a
 * wrong (or impossible) libc guess still loads the other build instead of failing outright.
 */
export function resolveNativeTargets(
  platform: string,
  arch: string,
  libc: LinuxLibc | undefined
): NativeTarget[] {
  if (platform === 'linux') {
    const order: LinuxLibc[] = libc === 'musl' ? ['musl', 'gnu'] : ['gnu', 'musl'];

    return order
      .map((variant) => linuxTarget(arch, variant))
      .filter((target): target is NativeTarget => target !== undefined);
  }

  const name =
    platform === 'darwin' && (arch === 'x64' || arch === 'arm64')
      ? `darwin-${arch}`
      : platform === 'win32' && arch === 'x64'
        ? 'win32-x64-msvc'
        : undefined;

  return name ? [{ binaryName: `node-wreq.${name}.node`, packageName: `@node-wreq/${name}` }] : [];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds the error thrown when no candidate loads, keeping every candidate's own failure. */
export function createBindingLoadError(
  platform: string,
  arch: string,
  attempts: BindingLoadAttempt[]
): Error {
  const details = attempts
    .map((attempt) => `  - ${attempt.id}: ${describeError(attempt.error).split('\n')[0]}`)
    .join('\n');

  // A module that exists but fails to load (glibc too old, missing symbol, ...) is the
  // interesting failure; "Cannot find module" for the other candidates is just noise.
  const cause =
    attempts.find(
      (attempt) => (attempt.error as { code?: unknown } | null)?.code !== 'MODULE_NOT_FOUND'
    ) ?? attempts[0];

  const error = new Error(
    `Failed to load native module for ${platform}-${arch}. ` +
      `Make sure the matching @node-wreq platform package is installed or build the local native module. ` +
      `Supported platforms: ${SUPPORTED_TARGETS}.\nTried:\n${details}`
  ) as Error & { cause?: unknown; errors: BindingLoadAttempt[] };

  error.cause = cause?.error;
  error.errors = attempts;

  return error;
}

/** Requires each candidate in order and returns the first that loads. */
export function loadFirstBinding<T>(
  ids: string[],
  load: (id: string) => T
):
  | { binding: T; attempts: BindingLoadAttempt[] }
  | { binding?: undefined; attempts: BindingLoadAttempt[] } {
  const attempts: BindingLoadAttempt[] = [];

  for (const id of ids) {
    try {
      return { binding: load(id), attempts };
    } catch (error) {
      attempts.push({ id, error });
    }
  }

  return { attempts };
}

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function runLddVersion(): string | undefined {
  // musl's ldd prints its version to stderr and exits non-zero, so capture both streams.
  const result = spawnSync('ldd', ['--version'], { encoding: 'utf8', timeout: 2_000 });

  if (result.error) {
    return undefined;
  }

  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

function readProcessReport():
  | { glibcVersionRuntime?: unknown; sharedObjects?: unknown }
  | undefined {
  // `excludeNetwork` is missing from older @types/node.
  const report = process.report as
    | (NodeJS.ProcessReport & { excludeNetwork?: boolean })
    | undefined;

  if (typeof report?.getReport !== 'function') {
    return undefined;
  }

  // Collecting network interfaces can block for seconds on some hosts and is not needed here.
  const excludeNetwork = report.excludeNetwork;

  report.excludeNetwork = true;

  try {
    const result = report.getReport() as {
      header?: { glibcVersionRuntime?: unknown };
      sharedObjects?: unknown;
    };

    return {
      glibcVersionRuntime: result.header?.glibcVersionRuntime,
      sharedObjects: result.sharedObjects,
    };
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}

function loadNativeBinding(): NativeBinding {
  const platform = process.platform;
  const arch = process.arch;
  const libc =
    platform === 'linux'
      ? detectLinuxLibc({
          report: readProcessReport,
          readFile: readTextFile,
          lddVersion: runLddVersion,
        })
      : undefined;

  const targets = resolveNativeTargets(platform, arch, libc);

  if (targets.length === 0) {
    throw new Error(
      `Unsupported platform: ${platform}-${arch}. Supported platforms: ${SUPPORTED_TARGETS}`
    );
  }

  const ids = [
    ...targets.flatMap((target) => [
      target.packageName,
      resolve(__dirname, '../../rust', target.binaryName),
    ]),
    resolve(__dirname, '../../rust/node-wreq.node'),
  ];

  const result = loadFirstBinding(ids, (id) => require(id) as NativeBinding);

  if (result.binding) {
    return result.binding;
  }

  throw createBindingLoadError(platform, arch, result.attempts);
}

export function getBinding(): NativeBinding {
  nativeBinding ??= loadNativeBinding();

  return nativeBinding;
}

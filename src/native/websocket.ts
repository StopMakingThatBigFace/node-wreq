import type {
  NativeWebSocketConnectOptions,
  NativeWebSocketConnection,
  NativeWebSocketReadResult,
} from '../types';
import { Buffer } from 'node:buffer';
import { getBinding } from './binding';

export function nativeWebSocketConnect(options: NativeWebSocketConnectOptions): {
  handle: number;
  promise: Promise<NativeWebSocketConnection>;
} {
  return getBinding().websocketConnect(options);
}

export function nativeWebSocketCancelConnect(handle: number): boolean {
  return getBinding().websocketCancelConnect(handle);
}

export async function nativeWebSocketRead(handle: number): Promise<NativeWebSocketReadResult> {
  return getBinding().websocketRead(handle);
}

export async function nativeWebSocketSendText(handle: number, text: string): Promise<void> {
  return getBinding().websocketSendText(handle, text);
}

export async function nativeWebSocketSendBinary(handle: number, data: Uint8Array): Promise<void> {
  return getBinding().websocketSendBinary(handle, Buffer.from(data));
}

export async function nativeWebSocketClose(
  handle: number,
  code?: number,
  reason?: string,
  closeTimeout?: number
): Promise<void> {
  // The binding also accepts the closing-handshake timeout as a fourth argument.
  const close = getBinding().websocketClose as (
    handle: number,
    code?: number,
    reason?: string,
    closeTimeout?: number
  ) => Promise<void>;

  return close(handle, code, reason, closeTimeout);
}

export function nativeWebSocketTerminate(handle: number): boolean {
  return getBinding().websocketTerminate(handle);
}

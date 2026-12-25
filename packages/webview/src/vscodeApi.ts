import type { WebviewToHostMessage } from '@drommedhar/shared';

interface VsCodeApi {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
    __VEXIL_STANDALONE__?: boolean;
  }
}

export function isStandaloneMode(): boolean {
  return typeof window !== 'undefined' && window.__VEXIL_STANDALONE__ === true;
}

let cachedApi: VsCodeApi | undefined;

export function getVsCodeApi(): VsCodeApi {
  if (cachedApi) return cachedApi;
  if (typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function') {
    cachedApi = window.acquireVsCodeApi();
    return cachedApi;
  }
  cachedApi = {
    postMessage: () => {},
    getState: () => undefined,
    setState: () => {},
  };
  return cachedApi;
}

export function postToHost(message: WebviewToHostMessage): void {
  getVsCodeApi().postMessage(message);
}

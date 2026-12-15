import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { COMPANION_WS_PATH } from './companion/types.ts';

export const LIVE_WS_PATH = '/ws/live' as const;

export interface ServerUpgradeHandlerOptions {
  isProduction: boolean;
  disableHmr: boolean;
  hmrBasePath?: string;
  onLiveUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  onCompanionUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  onDevHmrNoopUpgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

export function rejectUpgradeSocket(socket: Duplex): void {
  if (socket.destroyed) return;
  try {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  } catch {
    // Socket may already be closing or non-writable
  }
  socket.destroy();
}

function getSingleWsProtocol(header: string | string[] | undefined): string {
  if (typeof header === 'string') {
    return header.trim();
  }
  if (Array.isArray(header) && header.length === 1 && typeof header[0] === 'string') {
    return header[0].trim();
  }
  return '';
}

/**
 * Strict WebSocket upgrade router used by server.ts.
 * Routes only explicitly allowed endpoints (/ws/live, /ws/companion, and dev-only Vite HMR),
 * and immediately rejects & destroys sockets for all unrecognized or invalid upgrade paths.
 */
export function createServerUpgradeHandler(
  options: ServerUpgradeHandlerOptions,
): (request: IncomingMessage, socket: Duplex, head: Buffer) => void {
  const hmrBasePath = options.hmrBasePath ?? '/';

  return (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    try {
      const rawUrl = request.url;
      if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
        rejectUpgradeSocket(socket);
        return;
      }

      const url = new URL(rawUrl, 'http://localhost');

      if (url.pathname === LIVE_WS_PATH) {
        options.onLiveUpgrade(request, socket, head);
        return;
      }

      if (url.pathname === COMPANION_WS_PATH) {
        options.onCompanionUpgrade(request, socket, head);
        return;
      }

      if (!options.isProduction && url.pathname === hmrBasePath) {
        const protocol = getSingleWsProtocol(request.headers['sec-websocket-protocol']);
        if (options.disableHmr) {
          if (protocol === 'vite-hmr' && options.onDevHmrNoopUpgrade) {
            options.onDevHmrNoopUpgrade(request, socket, head);
            return;
          }
        } else if (protocol === 'vite-hmr' || protocol === 'vite-ping') {
          // Defer legitimate Vite HMR connections in development to Vite's upgrade listener.
          return;
        }
      }

      rejectUpgradeSocket(socket);
    } catch {
      rejectUpgradeSocket(socket);
    }
  };
}

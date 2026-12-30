import type { ConnectOverCDPTransport } from '@playwright/test';

/**
 * 本物のタブの表示・非表示を試すための、ブラウザへの中継。
 * Playwright 1.66 からは noDefaults でもページに focus emulation を掛け、裏のタブも visible のままになる
 * （意図した変更で、切る設定は無い。microsoft/playwright#44101・#44903）。その命令だけをブラウザへ渡さない。
 */
export async function realVisibilityTransport(endpoint: string): Promise<ConnectOverCDPTransport> {
  const socket = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(Error('CDP connection failed')), { once: true });
  });
  const transport: ConnectOverCDPTransport = {
    send(message) {
      const { id, method, sessionId } = message as {
        id: number;
        method: string;
        sessionId?: string;
      };
      if (method === 'Emulation.setFocusEmulationEnabled') {
        queueMicrotask(() => transport.onmessage?.({ id, sessionId, result: {} }));
        return;
      }
      socket.send(JSON.stringify(message));
    },
    close: () => socket.close(),
  };
  socket.addEventListener('message', (e) => transport.onmessage?.(JSON.parse(String(e.data))));
  socket.addEventListener('close', () => transport.onclose?.());
  return transport;
}

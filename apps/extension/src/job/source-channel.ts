import { PolicyDeniedError } from "@dezoomify/browser-runtime";
import type { WxtBrowser } from "wxt/browser";
import type { SourceMessage, SourceQuery } from "./source-protocol.ts";

type ExtensionPort = ReturnType<WxtBrowser["tabs"]["connect"]>;

/** Own the job end of a document's port. Disconnect rejects every pending read. */
export function createSourceChannel(port: ExtensionPort) {
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  let nextId = 0;
  let closed = false;
  let readyResolve: (value: unknown) => void = () => {};
  let readyReject: (error: unknown) => void = () => {};
  const readyPromise = new Promise<unknown>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A disconnection after successful setup may occur when nobody is waiting.
  void readyPromise.catch(() => {});

  const lost = () =>
    new PolicyDeniedError({
      blocked_reason: "source-document-lost",
      transport: "browser-session",
    });
  const onMessage = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const message = value as Record<string, unknown>;
    if (message.type === "ready") {
      readyResolve(message);
      return;
    }
    if (message.type !== "result" || typeof message.id !== "number") return;
    pending.get(message.id)?.resolve(message.result);
  };
  const fail = (reason: unknown) => {
    if (closed) return;
    closed = true;
    readyReject(reason);
    for (const call of pending.values()) call.reject(reason);
    pending.clear();
    port.onMessage.removeListener(onMessage);
    port.onDisconnect.removeListener(onDisconnect);
  };
  const onDisconnect = () => fail(lost());
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(onDisconnect);

  // An explicit HTTP cancellation waits for the read's reply, which arrives
  // after fetch cleanup. The operation deadline still bounds that wait.
  function read(
    query: SourceQuery,
    signal: AbortSignal,
    cancelSignal?: AbortSignal,
  ): Promise<unknown> {
    if (closed) return Promise.reject(lost());
    signal.throwIfAborted();
    cancelSignal?.throwIfAborted();
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const settle = (callback: (value: unknown) => void, value: unknown) => {
        pending.delete(id);
        signal.removeEventListener("abort", abort);
        cancelSignal?.removeEventListener("abort", cancel);
        callback(value);
      };
      const send = (message: SourceMessage) => port.postMessage(message);
      const cancel = () => {
        try {
          send({ type: "cancel", id });
        } catch {
          // The deadline or disconnect settles reads even if cancellation cannot be sent.
        }
      };
      const abort = () => {
        cancel();
        settle(reject, signal.reason);
      };
      pending.set(id, {
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
      });
      signal.addEventListener("abort", abort, { once: true });
      cancelSignal?.addEventListener("abort", cancel, { once: true });
      try {
        send({ type: "read", id, query });
      } catch {
        settle(reject, lost());
      }
    });
  }

  return {
    ready: readyPromise,
    read,

    dispose(): void {
      fail(lost());
      try {
        port.disconnect();
      } catch {
        // A navigated frame already closed this channel.
      }
    },
  };
}

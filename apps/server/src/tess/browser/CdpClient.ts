// oxlint-disable effecttsgo/global-timers -- CDP promise callbacks own and clear their response deadlines outside the Effect runtime.
type Params = Record<string, unknown>;
type Message = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Params;
  result?: unknown;
  error?: { message: string };
};
type Pending = {
  finish: (error?: Error, value?: unknown) => void;
  session: string | undefined;
};

export class CdpClient {
  #socket: WebSocket;
  #next = 1;
  #pending = new Map<number, Pending>();
  #events = new Map<string, Set<(params: Params) => void>>();

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.onmessage = ({ data }) => {
      let msg: Message;
      try {
        msg = JSON.parse(String(data));
      } catch {
        this.close();
        return;
      }
      if (msg.id !== undefined) {
        this.#pending
          .get(msg.id)
          ?.finish(msg.error ? new Error(msg.error.message) : undefined, msg.result);
      } else if (msg.method) {
        if (msg.method === "Target.detachedFromTarget") {
          for (const p of this.#pending.values()) {
            if (p.session === msg.params?.sessionId) p.finish(new Error("Tab detached"));
          }
        }
        for (const fn of this.#events.get(`${msg.sessionId ?? ""}:${msg.method}`) ?? [])
          fn(msg.params ?? {});
      }
    };
    socket.onclose = () => this.#dispose();
    socket.onerror = () => this.close();
  }

  static async connect(url: string, timeout = 5000) {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        socket.onopen = socket.onerror = socket.onclose = null;
        if (error) {
          socket.close();
          reject(error);
        } else resolve();
      };
      const timer = setTimeout(() => finish(new Error("CDP connection timed out")), timeout);
      socket.onopen = () => finish();
      socket.onerror = socket.onclose = () => finish(new Error("CDP connection failed"));
    });
    return new CdpClient(socket);
  }

  send<T = Params>(
    method: string,
    params: Params = {},
    session?: string,
    timeout = 10000,
  ): Promise<T> {
    if (this.#socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error("CDP is closed"));
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (error) reject(new Error(`${method}: ${error.message}`, { cause: error }));
        else resolve(value as T);
      };
      const timer = setTimeout(() => finish(new Error("timed out")), timeout);
      this.#pending.set(id, { finish, session });
      try {
        this.#socket.send(JSON.stringify({ id, method, params, sessionId: session }));
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  on(method: string, session: string | undefined, fn: (params: Params) => void) {
    const key = `${session ?? ""}:${method}`;
    const handlers = this.#events.get(key) ?? new Set();
    handlers.add(fn);
    this.#events.set(key, handlers);
    return () => {
      handlers.delete(fn);
      if (!handlers.size) this.#events.delete(key);
    };
  }

  #dispose() {
    for (const p of this.#pending.values()) p.finish(new Error("CDP disconnected"));
    this.#events.clear();
  }

  close() {
    this.#dispose();
    this.#socket.close();
  }
}

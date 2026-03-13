import { MongoClient, Db } from "mongodb";

// Global state for singleton (survives Next.js hot reloads)
declare global {
  var __mongoSingletons: Map<string, MongoSingletonState> | undefined;
  var __mongoCleanupRegistered: boolean | undefined;
}

interface MongoSingletonState {
  clientPromise: Promise<MongoClient> | undefined;
  client: MongoClient | undefined;
}

export interface MongoSingletonOptions {
  /** MongoDB connection URI. Falls back to MONGODB_URI env var if not provided. */
  uri?: string;
  /** Max connections in pool. Default: 10 */
  maxPoolSize?: number;
  /** Min connections in pool. Default: 1 */
  minPoolSize?: number;
  /** Custom logger. Pass null to silence all logs. */
  logger?: ((level: "info" | "error", msg: string, data?: unknown) => void) | null;
  /** Called once after successful connection */
  onConnect?: (client: MongoClient) => void;
}

export interface MongoSingleton {
  getClient: () => Promise<MongoClient>;
  getDb: (dbName: string) => Promise<Db>;
  close: () => Promise<void>;
}

function defaultLogger(level: "info" | "error", msg: string, data?: unknown): void {
  if (level === "error") {
    console.error(msg, data ?? "");
  } else {
    console.info(msg, data ?? "");
  }
}

function getGlobalState(key: string): MongoSingletonState {
  if (!global.__mongoSingletons) {
    global.__mongoSingletons = new Map();
  }
  if (!global.__mongoSingletons.has(key)) {
    global.__mongoSingletons.set(key, {
      clientPromise: undefined,
      client: undefined,
    });
  }
  return global.__mongoSingletons.get(key)!;
}

function registerCleanupHandlers(
  state: MongoSingletonState,
  log: (level: "info" | "error", msg: string, data?: unknown) => void
): void {
  if (typeof process === "undefined" || global.__mongoCleanupRegistered) return;
  global.__mongoCleanupRegistered = true;

  const cleanup = async () => {
    if (state.client) {
      try {
        await state.client.close();
        state.client = undefined;
        state.clientPromise = undefined;
      } catch (err) {
        log("error", "❌ MongoDB cleanup error:", err);
      }
    }
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("beforeExit", cleanup);
}

export function createMongoSingleton(options: MongoSingletonOptions = {}): MongoSingleton {
  const {
    maxPoolSize = 10,
    minPoolSize = 1,
    logger = defaultLogger,
    onConnect,
  } = options;

  // null means silent, undefined means use default
  const log = logger === null
    ? () => {}
    : logger;

  function getUri(): string {
    const uri = options.uri ?? process.env.MONGODB_URI;
    if (!uri) {
      throw new Error(
        "[mongo-singleton] No URI provided. Pass `uri` option or set MONGODB_URI env var."
      );
    }
    return uri;
  }

  // Use URI as the global key so multiple singletons can coexist
  function getKey(): string {
    try {
      return options.uri ?? process.env.MONGODB_URI ?? "default";
    } catch {
      return "default";
    }
  }

  function getClientPromise(): Promise<MongoClient> {
    const state = getGlobalState(getKey());

    if (!state.clientPromise) {
      const client = new MongoClient(getUri(), { maxPoolSize, minPoolSize });
      state.client = client;
      state.clientPromise = client
        .connect()
        .then((c) => {
          log("info", "✅ MongoDB connected");
          onConnect?.(c);
          return c;
        })
        .catch((err) => {
          log("error", "❌ MongoDB connection error:", err);
          state.client = undefined;
          state.clientPromise = undefined;
          throw err;
        });

      registerCleanupHandlers(state, log);
    }

    return state.clientPromise;
  }

  async function getClient(): Promise<MongoClient> {
    return getClientPromise();
  }

  async function getDb(dbName: string): Promise<Db> {
    const client = await getClient();
    return client.db(dbName);
  }

  async function close(): Promise<void> {
    const state = getGlobalState(getKey());
    if (state.client) {
      await state.client.close();
      state.client = undefined;
      state.clientPromise = undefined;
    }
  }

  return { getClient, getDb, close };
}

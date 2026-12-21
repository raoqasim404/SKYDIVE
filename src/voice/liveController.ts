import { GeminiLiveSession } from "../providers/gemini";
import type { ProviderConfig } from "../types/provider";

/** Owns Gemini Live session creation and lifecycle outside the React view. */
export class GeminiLiveController {
  private session: GeminiLiveSession | null = null;

  create(): GeminiLiveSession {
    this.close();
    this.session = new GeminiLiveSession();
    return this.session;
  }

  connect(session: GeminiLiveSession, options: Parameters<GeminiLiveSession["connect"]>[0]): void {
    this.session = session;
    session.connect(options);
  }

  isReady(): boolean {
    return this.session?.isReady() ?? false;
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }

  setSession(session: GeminiLiveSession | null): void {
    this.session = session;
  }
}

export type GeminiLiveConfig = ProviderConfig;
